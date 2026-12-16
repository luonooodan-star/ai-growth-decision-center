import {
  useTask,
  readStored,
  saveStored,
  useWorkspaceScope,
} from '@/components/WorkspaceTasks';
import { Link, useLocation } from 'react-router-dom';
import type { BuyerChannelOption } from '@shared/buyer-channel-options';
import { getRoasReport } from '../../api/paid-growth';
import type { BiProduct } from '@shared/paid-growth.interface';
import {
  matchesRoasReport,
  roasReportChannels,
  roasChannelLabel,
} from '@shared/roas-report-filters';
import BehaviorComparisonTable from './BehaviorComparisonTable';
import {
  BEHAVIOR_LABELS,
  BEHAVIOR_ORDER,
  keyBehaviorEventNames,
  mergeBehaviorCounts,
} from '@shared/behavior-table';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { differenceInCalendarDays, format, subDays } from 'date-fns';
import { shanghaiCalendarToday } from '@shared/paid-growth-dates';
import { roasTotals, type RoasReport } from '@shared/roas-report';
import type {
  CreativeAnalysisJob,
  CreativeAnalysisReport,
} from '@shared/creative-analysis.interface';
import {
  startCreativeAnalysis,
  getCreativeAnalysis,
  cancelCreativeAnalysis,
} from '../../api/creative-analysis';
import ReferenceReportFilters from './ReferenceReportFilters';
import {
  matchesReferenceReport,
  reportChannel,
  REPORT_CHANNEL_NAMES,
} from '@shared/reference-report-filters';
import { useStandardsCatalog } from './BiStandards';
import AnalysisTabs from './AnalysisTabs';
const input = 'rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm';
const button =
  'rounded-lg bg-blue-600 px-4 py-2 text-sm text-white disabled:opacity-50';
const errorText = (e: unknown) =>
  axios.isAxiosError(e)
    ? String(e.response?.data?.message || e.message)
    : String(e);
const pct = (n: number | null, d: number) =>
  n === null || d <= 0 ? '—' : `${((100 * n) / d).toFixed(2)}%`;
export function RoasDataPage() {
  return <ReportPage behavior={false} />;
}
export function BehaviorDataPage() {
  return <ReportPage behavior />;
}
function ReportPage({ behavior }: { behavior: boolean }) {
  const location = useLocation();
  const visible =
    location.pathname === (behavior ? '/analysis/behavior' : '/roas');
  const [windowEnd] = useState(() =>
    behavior ? shanghaiCalendarToday() : subDays(shanghaiCalendarToday(), 1),
  );
  const [windowStart] = useState(
    () =>
      new Date(
        Math.max(
          new Date(2026, 10, 1).getTime(),
          subDays(windowEnd, 30).getTime(),
        ),
      ),
  );
  const resumeKey = 'report-active:' + behavior + ':' + useWorkspaceScope();
  const [resume] = useState(() =>
    readStored<{
      start: string;
      end: string;
      platform: 'all' | 'android' | 'ios';
      buyer: string;
      channel: string;
      job?: string;
    } | null>('sessionStorage', resumeKey, null),
  );
  const restore =
    resume &&
    resume.start >=
      (behavior ? format(windowStart, 'yyyy-MM-dd') : '2026-11-01') &&
    resume.end <= format(windowEnd, 'yyyy-MM-dd')
      ? resume
      : null;
  const [from, setFrom] = useState(() =>
      restore ? new Date(restore.start + 'T00:00:00') : windowStart,
    ),
    [to, setTo] = useState(() =>
      restore ? new Date(restore.end + 'T00:00:00') : windowEnd,
    );
  const [platform, setPlatform] = useState<'all' | 'android' | 'ios'>(
    restore?.platform ?? 'all',
  );
  const [buyer, setBuyer] = useState(restore?.buyer ?? ''),
    [channel, setChannel] = useState(restore?.channel ?? '');
  useEffect(() => {
    if (!visible || behavior) return;
    const q = new URLSearchParams(location.search);
    if (q.get('from') !== 'paid') return;
    const a = q.get('start') || '',
      b = q.get('end') || '';
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(a) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(b) ||
      !Number.isFinite(Date.parse(a) + Date.parse(b)) ||
      a > b ||
      b > format(windowEnd, 'yyyy-MM-dd') ||
      Date.parse(b) - Date.parse(a) > 30 * 86400000
    )
      return;
    setFrom(new Date(a + 'T00:00:00'));
    setTo(new Date(b + 'T00:00:00'));
    setPlatform(q.get('platform') === 'ios' ? 'ios' : 'android');
    setBuyer(q.get('buyer') || '');
    setChannel(q.get('channel') || '');
  }, [location, visible, behavior, windowEnd]);
  const [roas, setRoas] = useState<RoasReport>(),
    [report, setReport] = useState<CreativeAnalysisReport>();
  const [channelCatalog, setChannelCatalog] = useState<BiProduct[]>([]);
  const [channelRelations, setChannelRelations] = useState<
    BuyerChannelOption[]
  >([]);
  const [busy, setBusy] = useState(false),
    [progress, setProgress] = useState(''),
    [error, setError] = useState('');
  const [catalogReady, setCatalogReady] = useState(false);
  const [channelError, setChannelError] = useState('');
  const { catalogs } = useStandardsCatalog();
  const metadataPending = useRef(false);
  const metadataChecked = useRef(0);
  const loadChannelCatalog = useCallback(async () => {
    if (behavior || metadataPending.current) return;
    metadataPending.current = true;
    metadataChecked.current = Date.now();
    try {
      const [catalog, relations] = await Promise.allSettled([
        catalogs.options.read().then(setChannelCatalog),
        catalogs.relations.read().then(setChannelRelations),
      ]);
      setCatalogReady(
        catalog.status === 'fulfilled' && relations.status === 'fulfilled',
      );
      setChannelError(
        catalog.status === 'rejected' || relations.status === 'rejected'
          ? '渠道目录或优化师对应关系暂时读取失败，保留已有选项。'
          : '',
      );
    } catch {
      setChannelError('渠道目录暂时读取失败，暂用已加载 ROAS 数据中的渠道。');
    } finally {
      metadataPending.current = false;
    }
  }, [behavior, catalogs]);
  useEffect(() => {
    if (behavior || !visible) return;
    void loadChannelCatalog();
    const onFocus = () => {
      if (Date.now() - metadataChecked.current >= 60000)
        void loadChannelCatalog();
    };
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') onFocus();
    }, 60000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [behavior, loadChannelCatalog, visible]);
  const availableRoasChannels = useMemo(
    () =>
      roasReportChannels(
        channelCatalog,
        roas?.rows || [],
        platform,
        buyer,
        channelRelations,
      ),
    [channelCatalog, roas, platform, buyer, channelRelations],
  );
  useEffect(() => {
    if (
      !behavior &&
      channel &&
      catalogReady &&
      !(
        new URLSearchParams(location.search).get('channel') === channel &&
        location.pathname === '/roas'
      ) &&
      !busy &&
      !availableRoasChannels.includes(channel)
    )
      setChannel('');
  }, [behavior, channel, availableRoasChannels, catalogReady, busy, location]);
  const [loadedRoasScope, setLoadedRoasScope] = useState<{
    start: string;
    end: string;
    platform: typeof platform;
  }>();
  const [hourReport, setHourReport] = useState<CreativeAnalysisReport>();

  const abort = useRef<AbortController | null>(null),
    jobId = useRef('');
  useEffect(
    () => () => {
      abort.current?.abort();
      if (jobId.current)
        void cancelCreativeAnalysis(jobId.current).catch(() => {});
    },
    [],
  );
  const query = async (
    refresh = false,
    hourDate?: string,
    behaviorEvent?: string,
    hourPlatform?: 'android' | 'ios',
    existingJob?: string,
    retryFailed = false,
  ) => {
    if (hourDate) setHourReport(undefined);
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setError('');
    setProgress('正在查询');
    const q = {
      start: hourDate || format(from, 'yyyy-MM-dd'),
      end: hourDate || format(to, 'yyyy-MM-dd'),
      platform: hourPlatform || platform,
      refresh,
      ...(retryFailed ? { retryFailed: true } : {}),
      behaviorDetail: behavior,
      hourly: !!hourDate,
      ...(hourDate ? { behaviorEvent } : {}),
    };
    if (!hourDate)
      saveStored('sessionStorage', resumeKey, {
        ...q,
        buyer,
        channel,
        job: existingJob,
      });
    try {
      if (!behavior) {
        const result = await getRoasReport(
          q,
          controller.signal,
          setProgress,
          resumeKey,
        );
        if (controller.signal.aborted) return;
        setRoas(result);
        setLoadedRoasScope(q);
      } else {
        let job: CreativeAnalysisJob = existingJob
          ? await getCreativeAnalysis(existingJob, controller.signal)
          : await startCreativeAnalysis(q, controller.signal);
        jobId.current = job.id;
        if (!hourDate)
          saveStored('sessionStorage', resumeKey, {
            ...q,
            buyer,
            channel,
            job: job.id,
          });
        while (job.state === 'running') {
          setProgress(job.progress);
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(new Error('已停止等待'));
            };
            const timer = setTimeout(() => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve();
            }, 1500);
            controller.signal.addEventListener('abort', onAbort, {
              once: true,
            });
          });
          job = await getCreativeAnalysis(job.id, controller.signal);
        }
        if (job.report) {
          if (hourDate) setHourReport(job.report);
          else {
            setReport(job.report);
            setHourReport(undefined);
          }
        } else throw new Error(job.error || job.progress);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e));
    } finally {
      if (!hourDate) saveStored('sessionStorage', resumeKey, null);
      setBusy(false);
      jobId.current = '';
    }
  };
  useEffect(() => {
    if (!restore) return;
    const timer = setTimeout(
      () => void query(false, undefined, undefined, undefined, restore.job),
      0,
    );
    return () => clearTimeout(timer);
  }, []);
  const cancel = () => {
    abort.current?.abort();
    if (jobId.current)
      void cancelCreativeAnalysis(jobId.current).catch(() => {});
  };
  const stopTask = useTask(
    behavior ? '/analysis/behavior' : '/roas',
    behavior ? '行为分析' : 'ROAS 报表',
    busy,
    [
      platform,
      format(from, 'yyyy-MM-dd') + ' ～ ' + format(to, 'yyyy-MM-dd'),
      progress,
    ].join(' · '),
    error ||
      (!behavior &&
      (roas?.coverage?.some((s) => !s.complete) ||
        roas?.issues.some((i) => i.includes('更新未完成')))
        ? '部分数据缺失'
        : ''),
    cancel,
    () => void query(!behavior && !!roas?.coverage?.some((s) => !s.complete)),
  );
  const scope = {
    buyer,
    channel,
    platform,
    start: format(from, 'yyyy-MM-dd'),
    end: format(to, 'yyyy-MM-dd'),
  };
  const loaded = behavior ? report?.scope : loadedRoasScope;
  const covered =
    !!loaded &&
    scope.start >= loaded.start &&
    scope.end <= loaded.end &&
    (loaded.platform === 'all' || loaded.platform === scope.platform);
  const coverage = (roas?.coverage || []).filter(
    (slice) =>
      slice.date >= scope.start &&
      slice.date <= scope.end &&
      (platform === 'all' || platform === slice.platform),
  );
  const expectedSlices =
    (differenceInCalendarDays(to, from) + 1) * (platform === 'all' ? 2 : 1);
  const completeSlices = coverage.filter((slice) => slice.complete).length;
  const complete = covered && completeSlices === expectedSlices;
  const rows = useMemo(
    () =>
      covered
        ? (roas?.rows || []).filter((r) =>
            matchesRoasReport(r, {
              buyer,
              channel,
              platform,
              start: scope.start,
              end: scope.end,
            }),
          )
        : [],
    [covered, roas, buyer, channel, platform, scope.start, scope.end],
  );
  const totals = useMemo(() => roasTotals(rows), [rows]);
  const d7 = totals.days[7];
  const behaviorRows = covered
    ? (report?.rows || []).filter((r) =>
        matchesReferenceReport({ ...r, buyer: r.buyer || '' }, scope),
      )
    : [];
  const issues = behavior
    ? [...(report?.issues || []), ...(hourReport?.issues || [])]
    : roas?.issues;
  const exportCsv = () => {
    const groups = new Map<string, typeof behaviorRows>();
    for (const row of behaviorRows) {
      const key = JSON.stringify([
        row.platform,
        row.buyer || '未确认归属',
        REPORT_CHANNEL_NAMES[reportChannel(row.channel)] || row.channel,
      ]);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }

    const data = behavior
      ? [
          [
            '产品',
            '投放人员',
            '渠道',
            '日期',
            '应用内行为',
            '事件名',
            '去重用户数',
            '占样本比例',
            '事件次数',
          ],
          ...[...groups].flatMap(([key, group]) =>
            [...new Set(group.map((r) => r.date))]
              .sort()
              .reverse()
              .flatMap((date) => {
                const day = group.filter((r) => r.date === date),
                  base = day.reduce((n, r) => n + r.users, 0),
                  counts = mergeBehaviorCounts(day);
                return BEHAVIOR_ORDER.map((event) => {
                  const c = counts?.[event] || { users: 0, events: 0 };
                  const known =
                    !!counts && keyBehaviorEventNames(event).length > 0;
                  return [
                    ...JSON.parse(key),
                    date,
                    BEHAVIOR_LABELS[event] || event,
                    keyBehaviorEventNames(event).join(' / ') ||
                      '待确认源埋点名',
                    known ? c.users : '',
                    known && base ? (100 * c.users) / base : '',
                    known ? c.events : '',
                  ];
                });
              }),
          ),
        ]
      : [
          [
            '产品',
            '优化师',
            '渠道',
            '安装日期',
            '消耗',
            'D7 成熟收入',
            'D7 成熟 ROAS%',
            ...Array.from({ length: 15 }, (_, i) => `D${i} ROAS%`),
          ],
          [
            complete ? '当前筛选合计' : '已返回小计',
            rows.length + ' 条',
            '',
            '',
            totals.spend,
            d7.matureCount ? d7.matureRevenue : '',
            d7.maturePercent ?? '',
            ...totals.days.map((d) => d.percent ?? ''),
          ],
          ...rows.map((r) => [
            r.appId === 3 ? 'Mellow iOS' : 'Mellow Android',
            r.buyer,
            roasChannelLabel(r.channel),
            r.date,
            r.spend,
            r.days[7]?.complete ? r.days[7].revenue : '',
            r.days[7]?.complete && r.spend > 0
              ? (100 * r.days[7].revenue) / r.spend
              : '',
            ...r.days.map((d) =>
              d && r.spend > 0 ? (100 * d.revenue) / r.spend : '',
            ),
          ]),
        ];
    const url = URL.createObjectURL(
      new Blob(
        [
          '\uFEFF' +
            data
              .map((row) =>
                row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','),
              )
              .join('\n'),
        ],
        { type: 'text/csv;charset=utf-8' },
      ),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = behavior ? 'behavior-funnel.csv' : 'roas.csv';
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="mx-auto max-w-[1540px] space-y-6 px-6 py-8">
      {behavior && <AnalysisTabs />}
      <div>
        <p className="text-xs tracking-widest text-blue-600">
          PERFORMANCE ANALYSIS
        </p>
        <h1 className="mt-2 text-2xl font-semibold">
          {behavior ? '优化师 / 渠道行为漏斗' : 'ROAS数据查看'}
        </h1>
        <p className="mt-2 text-sm text-slate-500">
          {behavior
            ? '按日期对比应用内行为：去重用户数、占 D0 首开样本比例、事件次数。最新日期在左，点击某个事件或该事件某日的人数，只下探该事件的东八区小时分布。'
            : '安装同期群累计收入 ÷ 对应安装日全量媒体消耗。D0—D14，缺失值显示 —。Facebook Web 沿用投放数据的 W2A 系列归属。'}
        </p>
      </div>
      <ReferenceReportFilters
        value={{ platform, buyer, channel, from, to }}
        channels={
          behavior
            ? undefined
            : channel && !availableRoasChannels.includes(channel)
              ? [...availableRoasChannels, channel]
              : availableRoasChannels
        }
        min={windowStart}
        max={windowEnd}
        change={(v) => {
          setPlatform(v.platform);
          setBuyer(v.buyer);
          setChannel(v.channel);
          setFrom(v.from);
          setTo(v.to);
        }}
      />
      <div className="flex flex-wrap items-center gap-3">
        {!behavior && platform !== 'all' && (
          <Link
            className="text-sm text-blue-700"
            to={
              '/data?' +
              new URLSearchParams({
                from: 'roas',
                appId: platform === 'ios' ? '3' : '12',
                media: channel,
                buyer,
                start: scope.start,
                end: scope.end,
              })
            }
          >
            查看投放明细 ↗
          </Link>
        )}
        <button className={button} disabled={busy} onClick={() => void query()}>
          查询数据
        </button>
        <button
          className={input}
          disabled={busy}
          onClick={() => void query(true)}
        >
          重新抓取
        </button>
        {!behavior && (
          <Link
            className="text-sm text-blue-700"
            to={'/desk?date=' + scope.end}
          >
            核对 {scope.end} 投放 →
          </Link>
        )}
        {!behavior &&
          covered &&
          (!complete ||
            roas?.issues.some(
              (i) => i.includes('更新失败') || i.includes('更新未完成'),
            )) && (
            <button
              className={input}
              disabled={busy}
              onClick={() =>
                void query(
                  false,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  true,
                )
              }
            >
              仅补失败日期
            </button>
          )}
        {busy && (
          <button className={input} onClick={stopTask}>
            停止等待
          </button>
        )}
        <span className="text-xs text-slate-500">
          每日东八区 10:00
          后台更新；查询与筛选读取持久缓存，缺失日期首次补齐。仅“重新抓取”主动刷新。
        </span>
      </div>
      {busy && (
        <p role="status" className="text-sm text-blue-600">
          {progress}，保留已有结果…
        </p>
      )}
      {!behavior && buyer && availableRoasChannels.length === 0 && (
        <p className="text-sm text-slate-500">
          当前投放缓存中尚未找到 {buyer}{' '}
          的渠道记录；投放数据读取成功后，对应渠道会自动加入。
        </p>
      )}
      {!behavior && channelError && (
        <p className="text-sm text-amber-700">{channelError}</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      {!!issues?.length && (
        <details className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">
          <summary className="cursor-pointer">
            {issues.length} 项数据提示 · 查看详情
          </summary>
          {issues.map((issue, i) => (
            <p key={i}>{issue}</p>
          ))}
        </details>
      )}
      {!behavior && roas && (
        <div className="grid gap-4 sm:grid-cols-3 xl:grid-cols-5">
          {[
            [
              '当前筛选消耗',
              complete
                ? '$' + rows.reduce((n, r) => n + r.spend, 0).toFixed(2)
                : '—',
            ],
            [
              'D7 成熟 ROAS',
              !complete || d7.maturePercent === null
                ? '—'
                : d7.maturePercent.toFixed(2) + '%',
            ],
            ...[0, 7, 14].map((day) => [
              `D${day} 加权 ROAS`,
              complete && rows.length && rows.every((r) => r.days[day] !== null)
                ? pct(
                    rows.reduce((n, r) => n + r.days[day]!.revenue, 0),
                    rows.reduce((n, r) => n + r.spend, 0),
                  ) + (rows.some((r) => !r.days[day]!.complete) ? '*' : '')
                : '—',
            ]),
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl border bg-white p-5">
              <p className="text-xs text-slate-500">{label}</p>
              <p className="mt-2 text-2xl font-semibold">{value}</p>
            </div>
          ))}
        </div>
      )}
      <section className="rounded-2xl border bg-white p-5">
        <div className="mb-5 flex flex-wrap gap-3">
          <button
            className={input}
            onClick={exportCsv}
            disabled={
              behavior ? !behaviorRows.length : !complete || !rows.length
            }
          >
            导出 CSV
          </button>
          <span className="self-center text-xs text-slate-500">
            {loaded && `已加载 ${loaded.start}～${loaded.end} · `}数据时间：
            {(behavior ? report?.generatedAt : roas?.generatedAt)
              ? new Date(
                  (behavior ? report?.generatedAt : roas?.generatedAt)!,
                ).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
              : '尚未查询'}
          </span>
        </div>
        {!covered && (
          <p className="mb-4 text-sm text-slate-500">
            所选日期或平台尚未查询，请点击查询数据。
          </p>
        )}
        {!behavior && covered && !complete && (
          <p className="mb-4 text-sm text-amber-700">
            数据未完整返回 · 已完成 {completeSlices}/{expectedSlices}{' '}
            个平台日期。下方仅列已返回数据。
          </p>
        )}
        {behavior ? (
          <BehaviorComparisonTable
            rows={behaviorRows}
            hourlyRows={covered ? hourReport?.rows || [] : []}
            busy={busy}
            onDrill={(date, event, app) => void query(false, date, event, app)}
          />
        ) : (
          <>
            {covered && (
              <div className="border-b bg-blue-50/50 p-4 text-sm">
                <div className="flex flex-wrap gap-x-7 gap-y-2">
                  <strong>
                    {complete ? '当前筛选合计' : '已返回小计'} · {rows.length}{' '}
                    条
                  </strong>
                  <span>
                    消耗{' '}
                    <b>{rows.length ? '$' + totals.spend.toFixed(2) : '—'}</b>
                  </span>
                  <span>D7 成熟 {d7.matureCount} 条</span>
                  <span>
                    成熟消耗{' '}
                    {d7.matureCount ? '$' + d7.matureCost.toFixed(2) : '—'}
                  </span>
                  <span>
                    成熟收入{' '}
                    {d7.matureCount ? '$' + d7.matureRevenue.toFixed(2) : '—'}
                  </span>
                  <strong className="text-blue-700">
                    D7 成熟 ROAS{' '}
                    {d7.maturePercent === null
                      ? '—'
                      : d7.maturePercent.toFixed(2) + '%'}
                  </strong>
                </div>
                <p className="mt-2 text-xs text-slate-500">
                  各日合计按有收入数据的记录加权。* 表示观察未完成，D7
                  成熟仅统计已完成观察的记录。缺失不补零。
                </p>
              </div>
            )}
            <div className="max-h-[68vh] overflow-auto">
              <table className="w-full min-w-[1800px] text-right text-sm">
                <thead className="sticky top-0 z-10 bg-slate-50">
                  <tr>
                    {[
                      '产品 / 人员 / 渠道',
                      '安装日期',
                      '全量消耗',
                      'D7 成熟',
                      ...Array.from({ length: 15 }, (_, i) => `D${i}`),
                    ].map((h) => (
                      <th className="min-w-24 px-3 py-3" key={h}>
                        {h}
                      </th>
                    ))}
                  </tr>
                  {rows.length > 0 && (
                    <tr className="border-t bg-blue-50 text-blue-900">
                      <th className="p-3 text-left">
                        {complete ? '筛选合计' : '已返回小计'}
                      </th>
                      <th className="px-3">{rows.length} 条</th>
                      <th className="px-3">${totals.spend.toFixed(2)}</th>
                      <th className="px-3">
                        {d7.maturePercent === null
                          ? '—'
                          : d7.maturePercent.toFixed(2) + '%'}
                      </th>
                      {totals.days.map((d, i) => (
                        <th
                          key={i}
                          className="px-3"
                          title={d.count + ' 条有数据'}
                        >
                          {d.percent === null
                            ? '—'
                            : d.percent.toFixed(2) +
                              '%' +
                              (d.count !== d.matureCount ? '*' : '')}
                        </th>
                      ))}
                    </tr>
                  )}
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i} className="border-t">
                      <td className="whitespace-nowrap px-3 py-3 text-left">
                        Mellow {r.appId === 3 ? 'iOS' : 'Android'} / {r.buyer} /{' '}
                        {roasChannelLabel(r.channel)}
                      </td>
                      <td className="whitespace-nowrap px-3">{r.date}</td>
                      <td className="px-3">${r.spend.toFixed(2)}</td>
                      <td className="bg-blue-50/40 px-3 font-medium text-blue-800">
                        {r.days[7]?.complete && r.spend > 0
                          ? ((100 * r.days[7].revenue) / r.spend).toFixed(2) +
                            '%'
                          : r.days[7]
                            ? '未成熟'
                            : '—'}
                      </td>
                      {r.days.map((d, j) => (
                        <td
                          key={j}
                          className={`px-3 py-3 ${d?.declining ? 'text-amber-700' : d && r.spend > 0 && d.revenue / r.spend >= 1 ? 'bg-emerald-50 text-emerald-700' : ''}`}
                          title={
                            d
                              ? `累计收入 $${d.revenue.toFixed(4)}；${d.complete ? '观察完成' : '观察未完成'}`
                              : '暂无数据'
                          }
                        >
                          {d && r.spend > 0
                            ? `${((100 * d.revenue) / r.spend).toFixed(2)}%${d.complete ? '' : '*'}${d.declining ? ' ↓' : ''}`
                            : '—'}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {complete && !rows.length && (
                <p className="py-12 text-center text-sm text-slate-500">
                  当前条件没有正消耗记录
                </p>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
