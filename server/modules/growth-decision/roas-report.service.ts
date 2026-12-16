import { biRows } from '@shared/paid-growth';
import { roasTotals } from '@shared/roas-report';
import type { Desk } from '@shared/desk';
import { ForbiddenException } from '@nestjs/common';
import { centerIdentity } from '../../common/utils/center-identity';
import { readCenterRole } from '../../common/utils/center-role';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { reportCutoff } from './report-freshness';
import { dorisWorkPriority } from './doris-query-gate';
import { ReportCacheService, reportCycle } from './report-cache.service';
import { Injectable } from '@nestjs/common';
import type { CreativeAnalysisQuery } from '@shared/creative-analysis.interface';
import { buildRoasReport, type RoasReport } from '@shared/roas-report';
import { PaidGrowthService } from './paid-growth.service';
import { validateCreativeAnalysisQuery } from './creative-analysis.service';
@Injectable()
export class RoasReportService {
  constructor(
    private readonly bi: PaidGrowthService,
    private readonly cache: ReportCacheService,
  ) {}
  async desk(date: string): Promise<Desk> {
    const who = centerIdentity.getStore();
    if (!who || (await readCenterRole(who)) !== 'operator')
      throw new ForbiddenException();
    const day = await this.bi.day(
      { date, level: 'products', levels: 'products,channels,optimizers' },
      undefined,
      true,
    );
    const audit: Desk['audit'] = [];
    const tasks = this.cache.tasks();
    for (const platform of ['ios', 'android'] as const) {
      const entry = this.cache.read<RoasReport>({
        kind: 'roas',
        platform,
        date,
        hourly: false,
      });
      if (!entry) continue;
      const { rows, issues, generatedAt } = entry.data;
      const totals = roasTotals(rows),
        d = totals.days[0];
      const failed = tasks.some(
        (t) =>
          t.kind === 'roas' &&
          t.date === date &&
          t.platform === platform &&
          t.error,
      );
      audit.push({
        appId: platform === 'ios' ? 3 : 12,
        spend: totals.spend,
        revenue:
          rows.length && d.matureCount === rows.length ? d.revenue : null,
        d7: totals.days[7].maturePercent,
        at: generatedAt,
        warning: failed
          ? 'ROAS 更新失败'
          : Date.parse(entry.updatedAt) < reportCutoff(date, 0)
            ? 'ROAS 首日快照过期'
            : issues.some((i) => i.includes('不是 Asia/Shanghai'))
              ? '媒体时区待核对'
              : undefined,
      });
    }
    const extras: Desk['extras'] = [];
    const seen = new Set<string>();
    for (const r of day.daily.rows) {
      const id = String(r.campaign_id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      extras.push({
        id,
        name: String(r.campaign_name || id),
        appId: Number(r.app_id),
        media: String(r.media_source || ''),
        level: 'campaigns',
      });
      if (extras.length >= 500) break;
    }
    return {
      date,
      updatedAt: day.daily.updatedAt,
      incomeAt: day.revenue.updatedAt,
      stale: day.daily.state !== 'cached' || day.revenue.state !== 'cached',
      rows: biRows([day]),
      baseline: this.bi.deskBaseline(day),
      audit,
      extras,
    };
  }
  async query(
    q: CreativeAnalysisQuery,
    progress?: (message: string) => void,
  ): Promise<RoasReport> {
    validateCreativeAnalysisQuery(q);
    if (dorisWorkPriority.getStore() !== 'background')
      this.cache.select(
        'roas',
        q.start,
        q.end,
        q.platform === 'all' ? ['android', 'ios'] : [q.platform],
      );
    const coverage: NonNullable<RoasReport['coverage']> = [];
    const rows: RoasReport['rows'] = [],
      issues = new Set<string>(),
      times: string[] = [];
    for (const platform of q.platform === 'all'
      ? (['android', 'ios'] as const)
      : [q.platform])
      for (
        let date = q.start;
        date <= q.end;
        date = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10)
      ) {
        progress?.(`正在读取 ${platform === 'ios' ? 'iOS' : '安卓'} · ${date}`);
        const task = { kind: 'roas' as const, date, platform, hourly: false };
        if (coverage.length && coverage.length % 4 === 0) await yieldToIO();
        const {
          entry: old,
          error: previousError,
          attempt,
        } = this.cache.readTracked<RoasReport>(task);
        let error = previousError;
        const slice = { date, platform, complete: !!old };
        const repair = q.retryFailed === true;
        coverage.push(slice);
        let report = old?.data;
        if (
          !repair &&
          !q.refresh &&
          !report &&
          error &&
          attempt === reportCycle()
        ) {
          issues.add(
            `${date} 暂无成功缓存；上次读取失败，请等待每日 10:00 更新或手动重新抓取。`,
          );
          continue;
        }
        const due =
          old &&
          Date.parse(old.updatedAt) < reportCutoff(date, 14) &&
          (!error || attempt !== reportCycle());
        if (repair ? !report || !!error : q.refresh || !report || due) {
          const next = await this.fetchDay({
            ...q,
            refresh: repair ? !!error : q.refresh,
            start: date,
            end: date,
            platform,
          });
          error = next.cacheable ? undefined : next.issues.join('；');
          if (next.cacheable) {
            this.cache.save(task, next);
            report = next;
            slice.complete = true;
          } else {
            this.cache.mark(task, reportCycle(), error);
            issues.add(`${date}：更新未完成${old ? '，保留上次成功缓存' : ''}`);
            next.issues.forEach((i) => issues.add(i));
            if (!report) report = next;
          }
        }
        rows.push(...report!.rows);
        report!.issues.forEach((i) => issues.add(i));
        if (report!.generatedAt) times.push(report!.generatedAt);
        if (error) issues.add(`${date} 上次更新失败：${error}`);
      }
    return {
      rows: rows.sort(
        (a, b) =>
          b.date.localeCompare(a.date) || a.buyer.localeCompare(b.buyer),
      ),
      issues: [...issues],
      coverage,
      generatedAt: times.sort()[0] || '',
    };
  }
  private async fetchDay(
    q: CreativeAnalysisQuery,
  ): Promise<RoasReport & { cacheable: boolean }> {
    const filters = {
      app_id: q.platform === 'all' ? [3, 12] : q.platform === 'ios' ? 3 : 12,
    };
    const base = { start_date: q.start, end_date: q.end };
    const dailyRequest = this.bi.part(
      {
        ...base,
        dataset: 'bi_ads.ads_paid_acquisition_daily',
        dimensions: [
          'app_id',
          'buyer_alias',
          'media_source',
          'campaign_id',
          'campaign_name',
          'report_date',
          'media_report_date_timezone',
        ],
        metrics: ['spend'],
        filters_json: JSON.stringify(filters),
      },
      !!q.refresh && dorisWorkPriority.getStore() !== 'background',
      new Date(reportCutoff(q.end)),
      'roas-report:v2',
    );
    // Background refresh yields its second slot to interactive work.
    if (dorisWorkPriority.getStore() === 'background') await dailyRequest;
    const cohortRequest = this.bi.part(
      {
        ...base,
        dataset: 'bi_ads.ads_paid_acquisition_cohort_metric',
        dimensions: [
          'app_id',
          'buyer_alias',
          'media_source',
          'campaign_id',
          'campaign_name',
          'install_date',
          'cohort_index',
          'observation_complete',
        ],
        metrics: ['cumulative_metric_value'],
        filters_json: JSON.stringify({
          ...filters,
          metric_id: 'revenue',
          cohort_unit: 'D',
          cohort_index: Array.from({ length: 15 }, (_, i) => i),
        }),
      },
      !!q.refresh,
      new Date(reportCutoff(q.end, 14)),
      'roas-report:v2',
    );
    const [daily, cohort] = await Promise.all([dailyRequest, cohortRequest]);
    const issues = [
      '收入沿用 Doris 同期群表时区；未独立核实。* 表示观察未完成；↓ 表示源累计收入较前一日回落。',
    ];
    for (const [label, part] of [
      ['消耗', daily],
      ['收入', cohort],
    ] as const)
      if (!['fresh', 'cached'].includes(part.state))
        issues.push(`${label}：${part.message || part.state}`);
    if (
      daily.rows.some((r) => r.media_report_date_timezone !== 'Asia/Shanghai')
    )
      issues.push('部分媒体消耗的时区不是 Asia/Shanghai 或缺失，请核对来源。');
    return {
      cacheable:
        ['fresh', 'cached'].includes(daily.state) &&
        ['fresh', 'cached'].includes(cohort.state),
      rows: ['fresh', 'cached'].includes(daily.state)
        ? buildRoasReport(
            daily.rows,
            ['fresh', 'cached'].includes(cohort.state) ? cohort.rows : [],
          )
        : [],
      generatedAt:
        [daily, cohort]
          .filter((part) => ['fresh', 'cached'].includes(part.state))
          .flatMap((part) => (part.updatedAt ? [part.updatedAt] : []))
          .sort()[0] || '',
      issues,
    };
  }
}
