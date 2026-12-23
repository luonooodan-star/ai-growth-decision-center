import { queryHealth } from './doris-query-gate';
import {
  snapshotTime,
  shanghaiDate,
  pointBucket,
  totalsFor,
  type Totals,
} from '@shared/paid-comparison';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { reportCutoff } from './report-freshness';
import { BadRequestException, Injectable } from '@nestjs/common';
import { LocalDatabaseService } from '@server/database/local-database.service';
import type { Baseline } from '@shared/desk';
import { BI_DIMENSIONS, biRows } from '@shared/paid-growth';
import {
  campaignMediaById,
  classifiedMediaPart,
  isFacebookMedia,
  normalizePaidMedia,
} from '@shared/paid-media-channel';
import {
  BI_LEVELS,
  BI_SOURCES,
  OPTIMIZER_TOTALS_CACHE,
  campaignHistoryDates,
  type BiCampaignHistoryQuery,
  type BiDay,
  type BiPart,
  type BiProduct,
  type BiQuery,
  type BiSource,
} from '@shared/paid-growth.interface';
import { GrowthDataFetchService } from './growth-data-fetch.service';
import { GrowthDecisionService } from './growth-decision.service';
import {
  completeBiQuery,
  optimizerReportDimensions,
  pairedD0Source,
} from './paid-growth-query';
import { personalScopeKey } from '../../common/utils/personal-doris';
import { centerIdentity } from '../../common/utils/center-identity';
import { readCenterRole } from '../../common/utils/center-role';

const DAILY = 'bi_ads.ads_paid_acquisition_daily';
const COHORT = 'bi_ads.ads_paid_acquisition_cohort_metric';
const dailyMetrics = [
  'spend',
  'impressions',
  'media_clicks',
  'media_installs',
  'adjust_installs',
];
// Stable source grouping lets BI and adjustment share verified raw cache keys,
// independent of the order of display columns. Campaign names identify W2A.
export function paidReportDimensions(
  levels: BiQuery['level'][],
  includeBuyer = false,
) {
  const selected = new Set(levels);
  if (includeBuyer) selected.add('optimizers');
  const ordered = [
    'adgroups',
    'creatives',
    'optimizers',
    'countries',
    'designers',
  ] as const;
  return [
    ...new Set([
      'app_id',
      'app_name',
      'media_source',
      ...BI_DIMENSIONS.campaigns,
      ...ordered
        .filter((level) => selected.has(level))
        .flatMap((level) => BI_DIMENSIONS[level]),
    ]),
  ];
}
export function biQueryLevels(q: BiQuery): BiQuery['level'][] {
  if (!q.levels) return [q.level];
  if (typeof q.levels !== 'string')
    throw new BadRequestException('查看维度无效');
  const levels = q.levels.split(',');
  if (
    !levels.length ||
    levels.length > 8 ||
    levels.some(
      (level) => !Object.hasOwn(BI_LEVELS, level) || level === 'overall',
    ) ||
    new Set(levels).size !== levels.length
  )
    throw new BadRequestException('查看维度无效');
  if (levels[0] !== q.level) throw new BadRequestException('查看维度无效');
  return levels as BiQuery['level'][];
}
export function validateBiQuery(q: BiQuery): void {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(q.date || '') ||
    !Number.isFinite(Date.parse(q.date)) ||
    new Date(q.date).toISOString().slice(0, 10) !== q.date
  )
    throw new BadRequestException('日期无效');
  if (!Object.hasOwn(BI_LEVELS, q.level))
    throw new BadRequestException('不支持的查看维度');
  biQueryLevels(q);
  if (q.appId && (!/^\d+$/.test(q.appId) || Number(q.appId) <= 0))
    throw new BadRequestException('产品 ID 无效');
  if (q.media && (typeof q.media !== 'string' || q.media.length > 100))
    throw new BadRequestException('渠道无效');
}

@Injectable()
export class PaidGrowthService {
  private readonly pending = new Map<string, Promise<BiPart>>();
  private readonly syncPending = new Map<string, Promise<BiProduct[]>>();
  private async query(args: Record<string, unknown>) {
    // All consumers share the bounded/fair gate in GrowthDataFetchService.
    // An extra unbounded FIFO here hides requests from its fairness policy.
    return this.fetcher.queryMetric(args, 4000);
  }
  lastDorisRead() {
    return this.fetcher.lastDorisRead();
  }
  constructor(
    private readonly database: LocalDatabaseService,
    private readonly fetcher: GrowthDataFetchService,
    private readonly growth: GrowthDecisionService,
  ) {}

  // Two rotating Shanghai dates per 10-minute slot. Never compare a different calendar day.
  private deskSlot(at: number) {
    return personalScopeKey() + ':desk:v1:' + (pointBucket(at) % 288);
  }
  deskBaseline(day: BiDay): Baseline[] | undefined {
    const at = snapshotTime(day);
    if (
      at === null ||
      day.date !== shanghaiDate(Date.now()) ||
      day.revenue.state !== 'cached' ||
      pointBucket(Date.parse(day.revenue.updatedAt || '')) !== pointBucket(at)
    )
      return;
    const prior = at - 86400000;
    try {
      const old = JSON.parse(
        this.database.getBiCache(this.deskSlot(prior)) || 'null',
      );
      if (old && pointBucket(Date.parse(old.updatedAt)) === pointBucket(prior))
        return old.rows;
    } catch {
      /* A missing baseline never blocks the report. */
    }
  }
  private pointKey(q: BiQuery, at: number) {
    return (
      personalScopeKey() +
      ':intraday:v1:' +
      JSON.stringify([
        q.appId || '',
        q.media || '',
        q.levels || q.level,
        pointBucket(at),
      ])
    );
  }
  intraday(q: BiQuery & { at: string }): Totals | null {
    validateBiQuery(q);
    const at = Number(q.at);
    if (
      !Number.isSafeInteger(at) ||
      Math.abs(at) > 8e15 ||
      shanghaiDate(at) !== q.date
    )
      return null;
    const saved = this.database.getBiCache(this.pointKey(q, at));
    if (!saved) return null;
    try {
      return JSON.parse(saved).totals ?? null;
    } catch {
      return null;
    }
  }

  async day(
    q: BiQuery,
    progress?: (message: string) => void,
    cacheOnly = false,
  ): Promise<BiDay> {
    validateBiQuery(q);
    const username = centerIdentity.getStore();
    const designer = username
      ? (await readCenterRole(username)) === 'designer'
      : false;
    const levels = biQueryLevels(q);
    const retryParts =
      typeof q.retryParts === 'string' ? q.retryParts.split(',') : [];
    if (
      q.retryParts !== undefined &&
      (q.refresh !== '1' ||
        !retryParts.length ||
        new Set(retryParts).size !== retryParts.length ||
        retryParts.some(
          (part) => !BI_SOURCES.some((source) => source === part),
        ))
    )
      throw new BadRequestException('重试指标无效');
    const filters = {
      ...(q.appId ? { app_id: Number(q.appId) } : {}),
      ...(q.media && !isFacebookMedia(q.media)
        ? { media_source: q.media }
        : {}),
    };
    const base = { start_date: q.date, end_date: q.date };
    const dailyOnly = designer || levels.includes('adgroups');
    // The all-channel optimizer table sums across campaigns. Other views still
    // need campaign names to identify Facebook Web, including channel filters.
    const compact =
      !!q.levels &&
      !q.media &&
      levels.includes('optimizers') &&
      levels.every((level) => level === 'products' || level === 'optimizers');
    const readPart = async (
      name: BiSource,
      args: Record<string, unknown>,
      source?: Parameters<typeof completeBiQuery>[0],
    ) => {
      const reuse = retryParts.length > 0 && !retryParts.includes(name);
      const result = await this.part(
        compact
          ? {
              ...args,
              dimensions: optimizerReportDimensions,
            }
          : args,
        q.refresh === '1' && !reuse,
        reuse ? Infinity : new Date(reportCutoff(q.date)),
        compact ? OPTIMIZER_TOTALS_CACHE : '',
        cacheOnly,
        source,
      );
      if (compact && result.state === 'missing') {
        // Read previous releases' verified cache without launching a wide query.
        const previous = await this.part(args, false, 300000, '', true);
        if (previous.updatedAt)
          return {
            ...previous,
            state: 'stale' as const,
            message: result.message,
          };
      }
      return result;
    };
    progress?.(
      dailyOnly ? '正在读取消耗和安装' : '正在读取消耗、安装和 D0 收入及事件',
    );
    const dailyRequest = readPart('daily', {
      ...base,
      dimensions: paidReportDimensions(levels, !designer),
      dataset: DAILY,
      metrics: dailyMetrics,
      filters_json: JSON.stringify(filters),
    });
    // Cohort source has no adgroup dimension. Never read revenue for designers.
    if (dailyOnly) {
      const daily = classifiedMediaPart(await dailyRequest, q.media);
      const unsupported: BiPart = {
        rows: [],
        state: 'unsupported',
        ...(designer
          ? {}
          : {
              message: 'cohort 数据源不提供广告组维度；D0 指标请在系列级查看',
            }),
      };
      return {
        date: q.date,
        level: q.level,
        ...(q.levels ? { levels } : {}),
        scopeAppId: q.appId ? Number(q.appId) : undefined,
        daily,
        revenue: unsupported,
        events: unsupported,
      };
    }
    const cohort = {
      ...base,
      dimensions: paidReportDimensions(levels),
      dataset: COHORT,
      metrics: ['metric_value'],
    };
    const mature = {
      ...filters,
      cohort_index: 0,
      cohort_unit: 'D',
    };
    const source = pairedD0Source((args) => this.query(args));
    const readMetric = (metric_id: 'revenue' | 'revenue_events') =>
      readPart(
        metric_id === 'revenue' ? 'revenue' : 'events',
        {
          ...cohort,
          filters_json: JSON.stringify({ ...mature, metric_id }),
        },
        source,
      );
    const [dailyRaw, revenueRaw, eventsRaw] = await Promise.all([
      dailyRequest,
      readMetric('revenue'),
      readMetric('revenue_events'),
    ]);
    const daily = classifiedMediaPart(dailyRaw, q.media);
    const campaignChannels = ['fresh', 'cached'].includes(dailyRaw.state)
      ? campaignMediaById(dailyRaw.rows)
      : undefined;
    const revenue = classifiedMediaPart(revenueRaw, q.media, campaignChannels);
    const events = classifiedMediaPart(eventsRaw, q.media, campaignChannels);
    const result: BiDay = {
      date: q.date,
      level: q.level,
      ...(q.levels ? { levels } : {}),
      scopeAppId: q.appId ? Number(q.appId) : undefined,
      daily,
      revenue,
      events,
    };
    const at = snapshotTime(result);
    if (
      !cacheOnly &&
      at !== null &&
      q.date === shanghaiDate(Date.now()) &&
      ['fresh', 'cached'].includes(daily.state)
    ) {
      try {
        if (
          !q.appId &&
          !q.media &&
          levels.length === 3 &&
          levels.includes('products') &&
          levels.includes('channels') &&
          levels.includes('optimizers') &&
          ['fresh', 'cached'].includes(revenue.state) &&
          pointBucket(Date.parse(revenue.updatedAt || '')) === pointBucket(at)
        ) {
          const key = this.deskSlot(at);
          const existing = this.database.getBiCache(key);
          if (!existing || JSON.parse(existing).updatedAt !== daily.updatedAt) {
            const rows = biRows([
              { ...result, levels: ['products', 'channels', 'optimizers'] },
            ]).map(({ key, spend, installs, cpi, d0Roas }) => ({
              key,
              spend,
              installs,
              cpi,
              d0Roas,
            }));
            if (rows.length <= 1000)
              this.database.saveBiCache(
                key,
                JSON.stringify({ updatedAt: daily.updatedAt, rows }),
              );
          }
        }
        const key = this.pointKey(q, at);
        const saved = this.database.getBiCache(key);
        if (saved && JSON.parse(saved).totals.revenue !== null) return result;
        const totals = totalsFor([result], q.media || '');
        const revenueAt = Date.parse(revenue.updatedAt || '');
        if (
          !Number.isFinite(revenueAt) ||
          pointBucket(revenueAt) !== pointBucket(at)
        )
          totals.revenue = null;
        if (!saved || totals.revenue !== null)
          this.database.saveBiCache(
            key,
            JSON.stringify({ updatedAt: daily.updatedAt, totals }),
          );
      } catch {
        /* Optional snapshots must never interrupt a successful report. */
      }
    }
    return result;
  }

  async campaignHistory(q: BiCampaignHistoryQuery): Promise<BiDay[]> {
    validateBiQuery({
      date: q.endDate,
      level: 'campaigns',
      appId: q.appId,
      media: q.media,
    });
    if (
      typeof q.appId !== 'string' ||
      !q.appId ||
      !q.media ||
      typeof q.campaignId !== 'string' ||
      !q.campaignId.trim() ||
      q.campaignId.length > 256
    )
      throw new BadRequestException('请指定产品、渠道和广告系列 ID');
    const dates = campaignHistoryDates(q.endDate, q.window === '30' ? 30 : 7);
    const username = centerIdentity.getStore();
    const designer = username
      ? (await readCenterRole(username)) === 'designer'
      : false;
    const filters = {
      app_id: Number(q.appId),
      campaign_id: q.campaignId,
      ...(isFacebookMedia(q.media) ? {} : { media_source: q.media }),
    };
    const unsupported: BiPart = { state: 'unsupported', rows: [] };
    const readRange = (field: 'report_date' | 'install_date') => {
      const daily = field === 'report_date';
      const dimensions = paidReportDimensions(
        ['campaigns'],
        daily && !designer,
      );
      const metric = daily
        ? {}
        : { cohort_index: 0, cohort_unit: 'D', metric_id: 'revenue' };
      const dataset = daily ? DAILY : COHORT;
      const metrics = daily ? dailyMetrics : ['metric_value'];
      const args = {
        start_date: dates[0],
        end_date: q.endDate,
        dataset,
        dimensions: [field, ...dimensions],
        metrics,
        filters_json: JSON.stringify(
          daily
            ? filters
            : {
                ...filters,
                cohort_unit: 'D',
                cohort_index: 0,
                metric_id: 'revenue',
              },
        ),
      };
      // Only project unfiltered campaign sources. A series-specific read cannot
      // establish completeness for the whole product or the whole channel.
      const scopes: Record<string, unknown>[] = [
        { app_id: filters.app_id },
        {},
      ];
      if (filters.media_source)
        scopes.unshift(
          { app_id: filters.app_id, media_source: filters.media_source },
          { media_source: filters.media_source },
        );
      return this.datedParts(dates, field, args, 'campaign-history:', {
        cacheOnly: q.cacheOnly === '1',
        refresh: q.refresh === '1',
        matches: (row) =>
          String(row.app_id) === q.appId &&
          String(row.campaign_id) === q.campaignId,
        sources: (date) =>
          scopes.flatMap((scope) =>
            [dimensions, paidReportDimensions(['optimizers', 'countries'])].map(
              (grouping) => ({
                start_date: date,
                end_date: date,
                dimensions: grouping,
                dataset,
                metrics,
                filters_json: JSON.stringify({ ...scope, ...metric }),
              }),
            ),
          ),
      });
    };
    const [daily, revenue] = await Promise.all([
      readRange('report_date'),
      designer ? undefined : readRange('install_date'),
    ]);
    return dates.map((date, index) => {
      const delivery = daily[index];
      const channels = ['fresh', 'cached'].includes(delivery.state)
        ? campaignMediaById(delivery.rows)
        : undefined;
      return {
        date,
        level: 'campaigns',
        scopeAppId: Number(q.appId),
        daily: classifiedMediaPart(delivery, q.media),
        revenue: classifiedMediaPart(
          revenue?.[index] ?? unsupported,
          q.media,
          channels,
        ),
        events: unsupported,
      };
    });
  }

  /** Store verified rows by calendar day, batching only adjacent gaps. */
  async datedParts(
    dates: string[],
    field: 'report_date' | 'install_date',
    args: Record<string, unknown>,
    namespace: string,
    options: {
      matches: (row: BiPart['rows'][number]) => boolean;
      sources?: (date: string) => Record<string, unknown>[];
      singleDayArgs?: (date: string) => Record<string, unknown>;
      cacheOnly?: boolean;
      refresh?: boolean;
    },
  ): Promise<BiPart[]> {
    const prefix = personalScopeKey() + ':';
    const keyFor = (date: string) =>
      options.singleDayArgs
        ? prefix + JSON.stringify(options.singleDayArgs(date))
        : prefix +
          namespace +
          JSON.stringify({
            ...args,
            start_date: date,
            end_date: date,
          });
    const cached = (key: string) => this.cachedPart(key);
    // Read old seven-day entries even after the window rolls forward.
    const legacy = new Map<string, BiPart>();
    if (namespace === 'campaign-history:') {
      for (const end of dates) {
        const window = campaignHistoryDates(end);
        const old = cached(
          prefix +
            namespace +
            JSON.stringify({ ...args, start_date: window[0], end_date: end }),
        );
        if (!old?.updatedAt) continue;
        for (const date of window) {
          if ((legacy.get(date)?.updatedAt || '') >= old.updatedAt) continue;
          legacy.set(date, {
            ...old,
            rows: old.rows.filter((row) => row[field] === date),
          });
        }
      }
    }
    const lookup = (date: string): BiPart => {
      let best = cached(keyFor(date));
      const old = legacy.get(date);
      if (
        old?.updatedAt &&
        (!best?.updatedAt || old.updatedAt > best.updatedAt)
      )
        best = old;
      for (const source of options.sources?.(date) || []) {
        const candidate = cached(prefix + JSON.stringify(source));
        if (
          !candidate?.updatedAt ||
          (best?.updatedAt && candidate.updatedAt <= best.updatedAt)
        )
          continue;
        best = { ...candidate, rows: candidate.rows.filter(options.matches) };
      }
      if (!best?.updatedAt) return { state: 'missing', rows: [] };
      return {
        ...best,
        state:
          Date.parse(best.updatedAt) >= reportCutoff(date) ? 'cached' : 'stale',
      };
    };
    const parts: BiPart[] = [];
    for (const date of dates) {
      if (options.sources) await yieldToIO();
      parts.push(lookup(date));
    }
    if (options.cacheOnly) return parts;
    const needed = (index: number) =>
      options.refresh || parts[index].state !== 'cached';
    for (let i = 0; i < dates.length; ) {
      if (!needed(i)) {
        i++;
        continue;
      }
      const first = i++;
      while (i < dates.length && needed(i)) i++;
      const range = dates.slice(first, i);
      const result = await this.part(
        { ...args, start_date: range[0], end_date: range[range.length - 1] },
        true,
        0,
        namespace,
        false,
        async (query) => {
          const result = await this.query(query);
          const dimensions = query.dimensions as string[];
          if (
            dimensions.includes(field) &&
            result.rows?.some(
              (row) =>
                !range.includes(String(row[field])) || !options.matches(row),
            )
          )
            throw new Error(
              'Doris 返回的日期、产品或系列与查询范围不一致，请重试',
            );
          return result;
        },
        false,
      );
      for (let j = first; j < i; j++) {
        const date = dates[j];
        if (result.state !== 'fresh') {
          parts[j] = {
            ...parts[j],
            state: parts[j].updatedAt ? 'stale' : 'missing',
            message: result.message,
          };
          continue;
        }
        const part = {
          ...result,
          rows: result.rows.filter((row) => row[field] === date),
        };
        const key = keyFor(date);
        this.database.saveBiCache(key, JSON.stringify(part), part);
        parts[j] = part;
      }
    }
    return parts;
  }

  /** Lightweight all-channel spend for the adjustment overview; shares the BI day cache. */
  channelSpend(date: string, appId: string, refresh = false): Promise<BiPart> {
    validateBiQuery({ date, appId, level: 'channels' });
    if (!appId) throw new BadRequestException('请先选择产品');
    const username = centerIdentity.getStore();
    return (
      username ? readCenterRole(username) : Promise.resolve('operator' as const)
    )
      .then((role) =>
        this.part(
          {
            start_date: date,
            end_date: date,
            dimensions: paidReportDimensions(['channels'], role !== 'designer'),
            dataset: DAILY,
            metrics: [
              'spend',
              'impressions',
              'media_clicks',
              'media_installs',
              'adjust_installs',
            ],
            filters_json: JSON.stringify({ app_id: Number(appId) }),
          },
          refresh,
          new Date(reportCutoff(date)),
        ),
      )
      .then((raw) => {
        const part = classifiedMediaPart(raw);
        const rows = part.rows.filter((row) => String(row.app_id) === appId);
        return rows.length === part.rows.length
          ? part
          : {
              ...part,
              rows,
              message: [
                part.message,
                `已排除 ${part.rows.length - rows.length} 条其他产品的数据`,
              ]
                .filter(Boolean)
                .join('；'),
            };
      });
  }

  private cachedPart(key: string): BiPart | undefined {
    const raw = this.database.getBiCache(key);
    if (!raw) return;
    try {
      const part: BiPart = JSON.parse(raw);
      // Earlier snapshots lacked a state field and were written only on success.
      if (
        Array.isArray(part?.rows) &&
        part.updatedAt &&
        Number.isFinite(Date.parse(part.updatedAt)) &&
        (part.state === undefined ||
          part.state === 'fresh' ||
          part.state === 'cached')
      )
        return part;
    } catch {
      /* Invalid snapshots are cache misses. */
    }
    return undefined;
  }

  part(
    args: Record<string, unknown>,
    refresh: boolean,
    ttl: number | Date = 300000,
    namespace = '',
    cacheOnly = false,
    source: Parameters<typeof completeBiQuery>[0] = (args) => this.query(args),
    persist = true,
  ): Promise<BiPart> {
    const key = personalScopeKey() + ':' + namespace + JSON.stringify(args);
    const readCache = () => this.cachedPart(key);
    // A large creative snapshot only needs decoding on forced reads if Doris fails.
    const cutoff = ttl instanceof Date ? ttl.getTime() : Date.now() - ttl + 1;
    const cache = !refresh || cacheOnly ? readCache() : undefined;
    if (cacheOnly)
      return Promise.resolve(
        cache
          ? {
              ...cache,
              state:
                cache.updatedAt && Date.parse(cache.updatedAt) >= cutoff
                  ? 'cached'
                  : 'stale',
            }
          : { rows: [], state: 'missing', message: '暂无缓存，等待抓取' },
      );
    if (!refresh && cache?.updatedAt && Date.parse(cache.updatedAt) >= cutoff) {
      queryHealth.hits++;
      return Promise.resolve({ ...cache, state: 'cached' });
    }
    const existing = this.pending.get(key);
    if (existing) {
      queryHealth.merged++;
      return existing;
    }
    if (!refresh) queryHealth.misses++;
    const promise = (async (): Promise<BiPart> => {
      try {
        const rows = await completeBiQuery(source, args);
        const part: BiPart = {
          rows,
          state: 'fresh',
          updatedAt: new Date().toISOString(),
        };
        if (persist) this.database.saveBiCache(key, JSON.stringify(part), part);
        return part;
      } catch (error: unknown) {
        const previous = refresh ? readCache() : cache;
        return {
          rows: previous?.rows || [],
          updatedAt: previous?.updatedAt,
          state: previous ? 'stale' : 'missing',
          message: error instanceof Error ? error.message : 'Doris 查询失败',
        };
      } finally {
        this.pending.delete(key);
      }
    })();
    this.pending.set(key, promise);
    return promise;
  }

  async products(): Promise<BiProduct[]> {
    const end = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Shanghai',
    });
    const start = new Date(Date.parse(end) - 29 * 86400000)
      .toISOString()
      .slice(0, 10);
    const part = await this.part(
      {
        dataset: DAILY,
        start_date: start,
        end_date: end,
        dimensions: ['app_id', 'app_name', 'media_source'],
        metrics: ['spend'],
        filters_json: '{}',
      },
      false,
    );
    if (part.state === 'missing' || part.state === 'stale')
      throw new BadRequestException(part.message || '产品发现失败，请稍后重试');
    const catalog = this.database.listBiProducts();
    const products = part.rows
      .filter((r) => Number(r.app_id) > 0 && r.app_name && r.media_source)
      .map((row) => {
        const appId = Number(row.app_id),
          name = String(row.app_name),
          channel = normalizePaidMedia(String(row.media_source));
        const product = catalog.find(
          (p) =>
            normalizePaidMedia(p.channel).toLowerCase() ===
              channel.toLowerCase() &&
            (p.dorisAppId === appId ||
              (!p.dorisAppId &&
                (p.name === name ||
                  (p.name.toLowerCase() === 'wingslite' &&
                    name === 'WingsLite(Android)')))),
        );
        return {
          appId,
          name,
          channel,
          spend: Number(row.spend),
          productId: product?.id,
        };
      });
    // The discovery query has no campaign name, so it cannot allocate W2A
    // spend. Expose Web as a selectable scope without inventing a spend value.
    const result = new Map<string, BiProduct>();
    for (const product of products) {
      const key = `${product.appId}:${product.channel.toLowerCase()}`;
      const existing = result.get(key);
      if (existing) existing.spend += product.spend;
      else result.set(key, product);
    }
    for (const product of products) {
      if (product.channel !== 'facebook') continue;
      const key = `${product.appId}:facebook_web`;
      if (result.has(key)) continue;
      const web = catalog.find(
        (p) =>
          p.dorisAppId === product.appId &&
          p.channel.toLowerCase() === 'facebook_web',
      );
      result.set(key, {
        ...product,
        channel: 'facebook_web',
        spend: 0,
        productId: web?.id,
      });
    }
    return [...result.values()];
  }

  async buyerChannelOptions() {
    const rows = await this.database.getBuyerChannelOptions();
    return rows.filter((row) => [3, 12].includes(row.appId));
  }

  /** Dropdown metadata is local/cached; opening the page never starts Doris work. */
  async productOptions(): Promise<BiProduct[]> {
    const catalog = this.database.listBiProducts();
    const result = new Map<string, BiProduct>();
    for (const product of catalog) {
      if (!product.dorisAppId) continue;
      const channel = normalizePaidMedia(product.channel);
      const key = `${product.dorisAppId}:${channel.toLowerCase()}`;
      if (result.has(key)) continue;
      result.set(key, {
        appId: product.dorisAppId,
        name: product.name,
        channel,
        spend: 0,
        productId: product.id,
      });
    }
    const end = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Shanghai',
    });
    const start = new Date(Date.parse(end) - 29 * 86400000)
      .toISOString()
      .slice(0, 10);
    const cached = await this.part(
      {
        dataset: DAILY,
        start_date: start,
        end_date: end,
        dimensions: ['app_id', 'app_name', 'media_source'],
        metrics: ['spend'],
        filters_json: '{}',
      },
      false,
      300000,
      '',
      true,
    );
    for (const row of cached.rows) {
      const appId = Number(row.app_id);
      if (!Number.isFinite(appId) || appId <= 0 || !row.app_name) continue;
      const channel = normalizePaidMedia(String(row.media_source || ''));
      if (!channel) continue;
      const key = `${appId}:${channel.toLowerCase()}`;
      const previous = result.get(key);
      result.set(key, {
        appId,
        name: String(row.app_name),
        channel,
        spend: (previous?.spend ?? 0) + Number(row.spend || 0),
        productId: previous?.productId,
      });
    }
    for (const product of [...result.values()]) {
      if (product.channel !== 'facebook') continue;
      const key = `${product.appId}:facebook_web`;
      if (!result.has(key))
        result.set(key, {
          ...product,
          channel: 'facebook_web',
          spend: 0,
          productId: undefined,
        });
    }
    return [...result.values()];
  }

  syncProducts(): Promise<BiProduct[]> {
    const scope = personalScopeKey();
    const existing = this.syncPending.get(scope);
    if (existing) return existing;
    const pending = this.registerProducts().finally(() => {
      this.syncPending.delete(scope);
    });
    this.syncPending.set(scope, pending);
    return pending;
  }
  private async registerProducts(): Promise<BiProduct[]> {
    const products = await this.products();
    for (const found of products) {
      if (found.spend <= 0) continue;
      const existing = found.productId
        ? this.database.getProduct(found.productId)
        : undefined;
      if (existing) {
        if (!existing.dorisAppId)
          this.database.saveProduct({ ...existing, dorisAppId: found.appId });
        continue;
      }
      const product = await this.growth.createProduct(
        {
          name: found.name,
          channel: found.channel,
          targetMetric: 'd0_roas',
          dorisSource: DAILY,
        },
        'growth',
      );
      this.database.saveProduct({ ...product, dorisAppId: found.appId });
      found.productId = product.id;
    }
    return products;
  }
}
