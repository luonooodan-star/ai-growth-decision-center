import {
  blockedReport,
  lostReportConnection,
  slowReport,
} from '@shared/report-failure';
import { detect } from '@shared/desk';
import { indexItems } from './DeskTools';
import { QuickActions, PageLinks } from './ReportLinks';
import { usePaidComparison } from './PaidComparison';
import {
  SavedViews,
  dates,
  initialFilter,
  dayKey,
  useGrid,
  copyValue,
} from './PaidViews';
import {
  useTask,
  useWorkspaceScope,
  readStored,
  saveStored,
} from '@/components/WorkspaceTasks';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  Database,
  Download,
  RefreshCw,
  ArrowRight,
  CalendarDays,
} from 'lucide-react';
import { differenceInCalendarDays, format, subDays } from 'date-fns';
import type { DateRange } from 'react-day-picker';
import axios from 'axios';
import { biRows } from '@shared/paid-growth';
import { verifiedNoSpend } from '@shared/campaign-visibility';
import {
  paidCampaignTargets,
  formatBiNumber as number,
} from './paid-growth-display';
import { PaidGrowthDailyRow } from './PaidGrowthDailyRow';
import { BiCampaignDetail } from './BiCampaignDetail';
import { BiTrend } from './BiTrend';
import { MellowSharedRoas } from './MellowSharedRoas';
import { useAuthorization } from '@/components/AuthorizationContext';
import { biChannelSpend, biSummaryFromRows } from '@shared/bi-summary';
import {
  paidGrowthQuickRange,
  shanghaiCalendarToday,
  type PaidGrowthPreset,
} from '@shared/paid-growth-dates';
import { biMetricSignal, indexStandards } from '@shared/metric-signals';
import { useBiStandards } from './BiStandards';
import {
  BI_LEVELS,
  BI_SOURCES,
  type BiDay,
  type BiLevel,
  type BiProduct,
  type BiRow,
} from '@shared/paid-growth.interface';
import {
  getBiDay,
  ReportConnectionError,
  syncBiProducts,
} from '@/api/paid-growth';
import type { MetaAdEntity } from '@shared/api.interface';
import { getMetaEntities } from '@/api/meta-operations';
import { CampaignMetaFilters, type MetaFilter } from './CampaignMetaFilters';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Calendar } from '@/components/ui/calendar';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from '@/components/ui/table';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';

const channelLabel = (channel: string) =>
  channel === 'facebook_web'
    ? 'Facebook Web'
    : channel === 'facebook'
      ? 'Facebook'
      : channel;
const BI_VIEW_LEVELS = (Object.keys(BI_LEVELS) as BiLevel[]).filter(
  (key) => key !== 'overall',
);
const errorText = (e: unknown) =>
  axios.isAxiosError(e)
    ? String(
        e.response?.data?.error?.message ||
          e.response?.data?.message ||
          e.message,
      )
    : e instanceof Error
      ? e.message
      : '请求失败';

type ReportDay = BiDay & { requestError?: string };
function unavailableDay(
  date: string,
  levels: BiLevel[],
  message: string,
): ReportDay {
  const missing = { state: 'missing' as const, rows: [], message };
  return {
    date,
    level: levels[0],
    levels,
    daily: missing,
    revenue: missing,
    events: missing,
    requestError: message,
  };
}
const allColumns: Array<{
  key: keyof BiRow;
  label: string;
  decimals?: number;
}> = [
  { key: 'spend', label: '消耗 ($)' },
  { key: 'impressions', label: '展示', decimals: 0 },
  { key: 'clicks', label: '点击', decimals: 0 },
  { key: 'ctr', label: 'CTR (%)' },
  { key: 'installs', label: 'Adjust 安装', decimals: 0 },
  { key: 'cpi', label: 'Adjust CPI ($)', decimals: 3 },
  { key: 'mediaInstalls', label: '媒体安装', decimals: 0 },
  { key: 'mediaCpi', label: '媒体 CPI ($)', decimals: 3 },
  { key: 'cpm', label: '买量 CPM ($)', decimals: 3 },
  { key: 'revenue', label: '当前 D0 收入 ($)' },
  { key: 'd0Roas', label: 'D0 收入 / 全部消耗 (%)' },
  { key: 'events', label: 'D0 收入事件数', decimals: 0 },
];
const designerColumns = allColumns.filter(
  (c) => !['revenue', 'd0Roas', 'events'].includes(c.key),
);
function DateRangeFilter({
  from,
  to,
  change,
  disabled,
  active,
}: {
  from: Date;
  to: Date;
  change: (range: { from: Date; to: Date }) => void;
  disabled?: boolean;
  active: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange>();
  const [rangeError, setRangeError] = useState('');
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);
  return (
    <Popover
      open={active && open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setDraft(undefined);
          setRangeError('');
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          aria-label="日期范围"
          disabled={disabled}
          className="justify-start gap-2"
        >
          <CalendarDays className="size-4" />
          {format(from, 'yyyy-MM-dd')} ～ {format(to, 'yyyy-MM-dd')}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto max-w-[calc(100vw-2rem)] overflow-x-auto p-2">
        <p className="px-2 pt-1 text-xs text-slate-500">
          连续点击开始日期和结束日期；同一天可点两次
        </p>
        <Calendar
          mode="range"
          numberOfMonths={2}
          selected={draft}
          onSelect={(_next, clickedDate) => {
            setRangeError('');
            if (!draft?.from || draft.to) {
              setDraft({ from: clickedDate, to: undefined });
              return;
            }
            const from = clickedDate < draft.from ? clickedDate : draft.from;
            const to = clickedDate < draft.from ? draft.from : clickedDate;
            if (differenceInCalendarDays(to, from) > 30) {
              setRangeError('一次最多查询 31 天，请重新选择');
              setDraft({ from: clickedDate, to: undefined });
              return;
            }
            change({ from, to });
            setOpen(false);
          }}
          disabled={{ after: shanghaiCalendarToday() }}
        />
        {rangeError && (
          <p className="px-2 pb-1 text-xs text-red-600">{rangeError}</p>
        )}
      </PopoverContent>
    </Popover>
  );
}

export default function PaidGrowthPage({ active }: { active: boolean }) {
  const location = useLocation();
  const activeRef = useRef(active);
  const lastEntry = useRef<string | undefined>(undefined);
  const [overlay, setOverlay] = useState<'product' | 'channel' | 'sync'>();
  useEffect(() => {
    activeRef.current = active;
    if (!active) setOverlay(undefined);
  }, [active]);
  const { role, username } = useAuthorization();
  const designer = role === 'designer';
  const available = designer ? designerColumns : allColumns;
  const pref = 'paid:v1:' + username + ':' + role;
  const workspace = useWorkspaceScope();
  const resumeKey = 'paid-active:' + workspace;
  const retryRef = useRef(false);
  const [recovery] = useState(() =>
    readStored<ReturnType<typeof initialFilter>>(
      'sessionStorage',
      resumeKey,
      undefined,
    ),
  );
  const [initial] = useState(() => recovery ?? initialFilter(pref));
  const { columns, styles, resize, controls, compact } = useGrid(
    pref + ':columns',
    available,
  );
  const [ascending, setAscending] = useState(initial?.asc ?? false);
  const [copied, setCopied] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(''), 1700);
    return () => clearTimeout(id);
  }, [copied]);
  const [mellowSharing, setMellowSharing] = useState(false);
  const [mellowScope, setMellowScope] = useState<{
    start: string;
    end: string;
    refresh: boolean;
    revision: number;
  } | null>(null);
  useEffect(() => {
    if (designer) return;
    const abort = new AbortController();
    void axios
      .get('/api/growth-decision/analysis/sharing', {
        signal: abort.signal,
        timeout: 15000,
      })
      .then((r) => setMellowSharing(r.data.enabled === true))
      .catch(() => {});
    return () => abort.abort();
  }, [designer]);
  const [trendScope, setTrendScope] =
    useState<Parameters<typeof BiTrend>[0]['scope']>(null);
  const [expectedDates, setExpectedDates] = useState<string[]>([]);
  const [params, setParams] = useSearchParams();
  const productRevision = useRef(0);
  const [products, setProducts] = useState<BiProduct[]>([]);
  const { catalogs, standards, standardsNotice, refreshStandards } =
    useBiStandards(active && !designer);
  const [badOnly, setBadOnly] = useState(false);
  const [badFirst, setBadFirst] = useState(initial?.badFirst ?? true);
  const [appId, setAppId] = useState(
    recovery?.appId ?? params.get('appId') ?? initial?.appId ?? '',
  );
  const [media, setMedia] = useState(
    recovery?.media ??
      params.get('media') ??
      (params.has('appId') ? '' : (initial?.media ?? '')),
  );
  const [start, setStart] = useState(() => dates(initial).from);
  const [end, setEnd] = useState(() => dates(initial).to);
  const [quickPreset, setQuickPreset] = useState<PaidGrowthPreset | null>(
    initial ? initial.preset : 'today',
  );
  const [levels, setLevels] = useState<BiLevel[]>(
    initial?.levels ?? ['products'],
  );
  const [days, setDays] = useState<ReportDay[]>([]);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [progress, setProgress] = useState('');
  const [failedDates, setFailedDates] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [metaEntities, setMetaEntities] = useState<MetaAdEntity[]>([]);
  const [metaFilter, setMetaFilter] = useState<MetaFilter>(null);
  const [historyLength, setHistoryLength] = useState<7 | 30>(7);
  const [selectedCampaign, setSelectedCampaign] = useState<BiRow | null>(null);
  const [sort, setSort] = useState<keyof BiRow>(
    available.find((c) => c.key === initial?.sort)?.key ?? 'spend',
  );
  const currentView = {
    appId,
    media,
    levels,
    preset: quickPreset,
    start: dayKey(start),
    end: dayKey(end),
    sort,
    asc: ascending,
    badFirst,
  };
  const [loadedScope, setLoadedScope] = useState('');
  const [loadedMedia, setLoadedMedia] = useState('');
  useEffect(() => {
    if (!active) {
      setSelectedCampaign(null);
      return;
    }
    if (lastEntry.current === location.key) return;
    lastEntry.current = location.key;
    const requested = new URLSearchParams(location.search);
    if (requested.get('from') === 'roas') {
      const a = requested.get('start'),
        b = requested.get('end');
      if (
        a &&
        b &&
        Number.isFinite(Date.parse(a)) &&
        Number.isFinite(Date.parse(b))
      ) {
        setStart(new Date(a + 'T00:00:00'));
        setEnd(new Date(b + 'T00:00:00'));
        setQuickPreset(null);
      }
      setLevels(
        requested.get('level') === 'campaigns'
          ? ['campaigns']
          : requested.get('level') === 'creatives'
            ? ['creatives']
            : requested.get('buyer')
              ? ['optimizers']
              : ['products', 'channels'],
      );
      setSearch(requested.get('term') || requested.get('buyer') || '');
      setMetaFilter(null);
      setBadOnly(false);
      setCollapsed(false);
    }
    if (!requested.has('appId') && !requested.has('media')) return;
    const product = requested.get('appId') || '';
    setAppId(product);
    setMedia(requested.get('media') || '');
    if (product !== '3') setMellowScope(null);
  }, [active, location.key, location.search]);
  const controller = useRef<AbortController | null>(null);
  const availableMedia = useMemo(
    () =>
      [
        ...new Set(
          products
            .filter((p) => !appId || String(p.appId) === appId)
            .map((p) => p.channel),
        ),
      ].sort(),
    [products, appId],
  );
  const validSelection = !media || availableMedia.includes(media);
  const queryScope = `${format(start, 'yyyy-MM-dd')} ～ ${format(end, 'yyyy-MM-dd')} / ${appId} / ${media} / ${levels.join(',')}`;
  useEffect(() => {
    const revision = ++productRevision.current;
    void catalogs.options
      .read()
      .then((rows) => {
        if (revision === productRevision.current) setProducts(rows);
      })
      .catch((e) => {
        if (revision === productRevision.current) setError(errorText(e));
      });
    return () => {
      productRevision.current++;
      controller.current?.abort();
    };
  }, [catalogs]);
  useEffect(() => {
    if (!products.length) return;
    if (appId && !products.some((p) => String(p.appId) === appId)) {
      setAppId('');
      setMedia('');
    } else if (media && !availableMedia.includes(media)) setMedia('');
  }, [products, appId, media, availableMedia]);

  const load = async (
    refresh = false,
    requestedLevels: BiLevel[] = levels,
    range = { from: start, to: end },
    retryOnly = false,
    onlyDate?: string,
  ) => {
    if (!validSelection) {
      setError('所选渠道不在当前产品范围内');
      return;
    }
    const dayCount = differenceInCalendarDays(range.to, range.from) + 1;
    if (dayCount < 1 || dayCount > 31) {
      setError('请选择 1～31 天；大范围请分月查询。');
      return;
    }
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setError('');
    setNotice('');
    const scope = `${format(range.from, 'yyyy-MM-dd')} ～ ${format(range.to, 'yyyy-MM-dd')} / ${appId} / ${media} / ${requestedLevels.join(',')}`;
    retryRef.current = false;
    const sameScope = loadedScope === scope;
    if (!sameScope) {
      setRowLimit(100);
      setDays([]);
    }
    const dates = Array.from({ length: dayCount }, (_, i) =>
      format(subDays(range.to, dayCount - i - 1), 'yyyy-MM-dd'),
    );
    const requestedDates =
      retryOnly && sameScope ? (onlyDate ? [onlyDate] : failedDates) : dates;
    saveStored('sessionStorage', resumeKey, { ...currentView, preset: null });
    setFailedDates([]);
    if (!retryOnly) {
      setMellowScope(
        appId === '3'
          ? {
              start: format(range.from, 'yyyy-MM-dd'),
              end: format(range.to, 'yyyy-MM-dd'),
              refresh,
              revision: Date.now(),
            }
          : null,
      );
      setTrendScope((previous) => {
        const next = {
          start: format(range.from, 'yyyy-MM-dd'),
          end: format(range.to, 'yyyy-MM-dd'),
          appId,
          media,
          reuseDetail: designer || !requestedLevels.includes('adgroups'),
          refresh,
          revision: Date.now(),
        };
        return !refresh &&
          previous &&
          previous.start === next.start &&
          previous.end === next.end &&
          previous.appId === next.appId &&
          previous.media === next.media &&
          previous.reuseDetail === next.reuseDetail
          ? previous
          : next;
      });
    }
    setExpectedDates(dates);
    setSelectedCampaign(null);
    setLoadedScope(scope);
    setLoadedMedia(media);
    if (activeRef.current)
      setParams(
        { ...(appId ? { appId } : {}), ...(media ? { media } : {}) },
        { replace: true },
      );
    const failures: string[] = onlyDate
      ? failedDates.filter((d) => d !== onlyDate)
      : [];
    const next = new Map((sameScope ? days : []).map((day) => [day.date, day]));
    const parts = designer ? (['daily'] as const) : BI_SOURCES;
    // Nearby cached responses arrive in bursts. Show the first day promptly,
    // then coalesce recomputations while still publishing before slow reads finish.
    let pendingDisplay: number | undefined;
    const displayDays = () => {
      pendingDisplay = undefined;
      if (!abort.signal.aborted)
        setDays(
          dates.flatMap((key) => (next.has(key) ? [next.get(key)!] : [])),
        );
    };
    let updated = 0;
    let connectionInterrupted = false;
    try {
      for (const date of requestedDates) {
        if (abort.signal.aborted) break;
        setProgress(
          `已更新 ${updated}/${requestedDates.length} 天 · 正在读取 ${date}`,
        );
        let value: ReportDay;
        const previous = next.get(date);
        const retryParts =
          retryOnly && previous
            ? parts.filter((part) =>
                ['missing', 'stale'].includes(previous[part].state),
              )
            : undefined;
        if (connectionInterrupted) {
          value = unavailableDay(
            date,
            requestedLevels,
            '报表连接中断，本次未查询该日。连接恢复后可重试。',
          );
        } else {
          try {
            value = await getBiDay(
              {
                date,
                level: requestedLevels[0],
                levels: requestedLevels.join(','),
                appId,
                media,
                refresh: refresh ? '1' : undefined,
                retryParts: retryParts?.length
                  ? retryParts.join(',')
                  : undefined,
              },
              abort.signal,
              (message) => {
                if (!abort.signal.aborted)
                  setProgress(
                    `已更新 ${updated}/${requestedDates.length} 天 · ${date} · ${message}`,
                  );
              },
              resumeKey,
            );
          } catch (e) {
            if (abort.signal.aborted) throw e;
            connectionInterrupted = e instanceof ReportConnectionError;
            value = unavailableDay(date, requestedLevels, errorText(e));
          }
        }
        if (abort.signal.aborted) break;
        // A transport failure on a targeted retry gives no new information
        // about the sources already verified in this same page scope.
        if (connectionInterrupted && retryParts && previous) {
          for (const part of parts) {
            if (!retryParts.includes(part)) value[part] = previous[part];
          }
        }
        const failed = parts.filter((part) =>
          ['missing', 'stale'].includes(value[part].state),
        );
        if (failed.length) {
          failures.push(date);
          for (const part of failed) {
            const cached = previous?.[part];
            if (cached?.updatedAt && !value[part].updatedAt)
              value[part] = {
                ...cached,
                state: 'stale',
                message: value[part].message || '读取失败，保留上次结果',
              };
          }
        } else updated++;
        next.set(date, value);
        if (date === requestedDates[0]) displayDays();
        else if (pendingDisplay === undefined)
          pendingDisplay = window.setTimeout(displayDays, 250);
      }
    } catch (e) {
      if (!abort.signal.aborted) setError(errorText(e));
    } finally {
      if (pendingDisplay !== undefined) {
        window.clearTimeout(pendingDisplay);
        displayDays();
      }
      if (!abort.signal.aborted) {
        saveStored('sessionStorage', resumeKey, null);
        setBusy(false);
        setProgress('');
        const issues = [...next.values()].flatMap((day) =>
          parts.map((part) => day[part].message || ''),
        );
        retryRef.current =
          !retryOnly &&
          !issues.some((message) => blockedReport.test(message)) &&
          (connectionInterrupted ||
            issues.some(
              (message) =>
                slowReport.test(message) ||
                lostReportConnection(message) ||
                /query_metric/.test(message),
            ));
        setFailedDates(failures);
      }
    }
  };
  const stopTask = useTask(
    '/data',
    '投放数据',
    busy,
    [
      products.find((p) => String(p.appId) === appId)?.name || '全部产品',
      media || '全部渠道',
      levels.map((l) => BI_LEVELS[l]).join('/'),
      progress,
    ].join(' · '),
    failedDates.length ? failedDates.length + ' 天未更新' : '',
    () => {
      controller.current?.abort();
      saveStored('sessionStorage', resumeKey, null);
      setBusy(false);
      setProgress('');
      setNotice('已停止等待，保留已返回数据。');
      setFailedDates(
        expectedDates.filter((date) => {
          const d = days.find((row) => row.date === date);
          return (
            !d ||
            (designer ? (['daily'] as const) : BI_SOURCES).some((k) =>
              ['missing', 'stale'].includes(d[k].state),
            )
          );
        }),
      );
    },
    () => {
      if (loadedScope === queryScope)
        void load(
          true,
          levels,
          { from: start, to: end },
          failedDates.length > 0,
        );
      else setNotice('筛选已更改，请确认后查询。');
    },
  );
  useEffect(() => {
    if (
      busy ||
      !active ||
      loadedScope !== queryScope ||
      !failedDates.length ||
      !retryRef.current
    )
      return;
    let due = false;
    const resume = () => {
      if (!due || !retryRef.current || document.hidden || !navigator.onLine)
        return;
      retryRef.current = false;
      void load(true, levels, { from: start, to: end }, true);
    };
    const timer = window.setTimeout(() => {
      due = true;
      resume();
    }, 20000);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [active, busy, loadedScope, queryScope, failedDates]);
  const recovered = useRef(false);
  useEffect(() => {
    if (
      !recovery ||
      recovered.current ||
      !validSelection ||
      appId !== recovery.appId ||
      media !== recovery.media
    )
      return;
    const timer = setTimeout(() => {
      recovered.current = true;
      void load();
    }, 0);
    return () => clearTimeout(timer);
  }, [validSelection, appId, media]);
  const reportLevels = useMemo(
    () => days[0]?.levels || (days[0] ? [days[0].level] : levels),
    [days, levels],
  );
  const rows = useMemo(() => biRows(days), [days]);
  useEffect(() => {
    if (designer || busy || loadedScope !== queryScope || !rows.length) return;
    const level = reportLevels.includes('creatives')
      ? 'creatives'
      : reportLevels.includes('campaigns')
        ? 'campaigns'
        : 'products';
    indexItems(
      workspace,
      'paid-' + level,
      rows.slice(0, 600).map((r) => ({
        warning:
          days.length === 1 &&
          days[0].daily.state !== 'stale' &&
          days[0].revenue.state !== 'stale'
            ? detect(r)[0]
            : undefined,
        title: r.label + ' · ' + r.appName + ' · ' + (r.campaignId || ''),
        path:
          '/data?' +
          new URLSearchParams({
            from: 'roas',
            level,
            appId: r.appId ? String(r.appId) : appId,
            media: media || '',
            term:
              level === 'products'
                ? ''
                : level === 'creatives'
                  ? r.label
                  : r.campaignId || r.label,
            start: format(start, 'yyyy-MM-dd'),
            end: format(end, 'yyyy-MM-dd'),
          }),
      })),
    );
  }, [rows, busy, queryScope, loadedScope, workspace, designer, reportLevels]);
  const [wide, setWide] = useState(false);
  const summary = useMemo(() => biSummaryFromRows(rows), [rows]);
  const displayedSpend = useMemo(
    () => (loadedMedia ? biChannelSpend(days, loadedMedia) : summary.spend),
    [days, loadedMedia, summary.spend],
  );
  const comparison = usePaidComparison(
    days,
    appId,
    media,
    !designer &&
      !busy &&
      !!days.length &&
      days.length === expectedDates.length &&
      loadedScope === queryScope,
  );
  const trendStandards = standards.filter(
    (p) =>
      String(p.dorisAppId) === trendScope?.appId &&
      (!trendScope?.media ||
        p.channel.toLowerCase() === trendScope.media.toLowerCase()),
  );
  const trendTarget =
    trendStandards.length === 1
      ? trendStandards[0].metrics.find((m) => m.key === 'd0_roas')
          ?.standardValue
      : undefined;
  const noSpend = useMemo(
    () =>
      reportLevels.includes('campaigns')
        ? verifiedNoSpend(days, expectedDates)
        : () => false,
    [days, expectedDates, reportLevels],
  );
  const hiddenCount = useMemo(
    () => rows.filter(noSpend).length,
    [rows, noSpend],
  );
  const standardFor = useMemo(() => indexStandards(standards), [standards]);
  const badRows = useMemo(() => {
    const bad = new Set<BiRow>();
    if (!standards.length) return bad;
    const keys = available.filter((c) =>
      ['cpi', 'cpm', 'd0Roas'].includes(c.key),
    );
    for (const row of rows) {
      if (
        keys.some(
          (c) => biMetricSignal(row, c.key, standardFor).state === 'bad',
        )
      )
        bad.add(row);
    }
    return bad;
  }, [rows, available, standardFor, standards.length]);
  const facebookCampaignIds = useMemo(() => {
    const ids = new Set<string>();
    if (!designer && reportLevels.includes('campaigns')) {
      for (const row of rows) {
        if (
          ['facebook', 'facebook_web'].includes(row.media.toLowerCase()) &&
          row.campaignId
        )
          ids.add(row.campaignId);
      }
    }
    return ids;
  }, [designer, rows, reportLevels]);
  const needsMeta =
    !designer &&
    (facebookCampaignIds.size > 0 ||
      selectedCampaign?.media.toLowerCase() === 'facebook');
  useEffect(() => {
    if (!needsMeta) return;
    const abort = new AbortController();
    let pending = false;
    let lastRead = -Infinity;
    const refresh = async () => {
      if (
        !activeRef.current ||
        document.hidden ||
        pending ||
        Date.now() - lastRead < 60_000
      )
        return;
      pending = true;
      lastRead = Date.now();
      try {
        const result = await getMetaEntities(abort.signal);
        if (!abort.signal.aborted) setMetaEntities(result);
      } catch (e) {
        if (!abort.signal.aborted) setError(errorText(e));
      } finally {
        pending = false;
      }
    };
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      abort.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [needsMeta]);
  const campaignMeta = useMemo(
    () => paidCampaignTargets(facebookCampaignIds, metaEntities),
    [facebookCampaignIds, metaEntities],
  );
  const filtered = useMemo(
    () =>
      rows
        .filter((r) => !noSpend(r))
        .filter((r) => !badOnly || !standards.length || badRows.has(r))
        .filter((row) => {
          if (!reportLevels.includes('campaigns') || !metaFilter) return true;
          const values =
            row.media.toLowerCase() === 'facebook' && row.campaignId
              ? campaignMeta.get(row.campaignId)?.[metaFilter.key]
              : undefined;
          return metaFilter.value === '__missing'
            ? !values?.length
            : values?.includes(metaFilter.value);
        })
        .filter((r) =>
          `${r.appName} ${r.media} ${r.label} ${r.campaignName || ''} ${r.campaignId || ''}`
            .toLowerCase()
            .includes(search.toLowerCase()),
        )
        .sort(
          (a, b) =>
            (badFirst ? Number(badRows.has(b)) - Number(badRows.has(a)) : 0) ||
            (a[sort] == null || b[sort] == null
              ? Number(a[sort] == null) - Number(b[sort] == null)
              : (ascending ? -1 : 1) * (Number(b[sort]) - Number(a[sort]))),
        ),
    [
      noSpend,
      rows,
      search,
      sort,
      ascending,
      reportLevels,
      metaFilter,
      campaignMeta,
      badOnly,
      standards.length,
      badFirst,
      badRows,
    ],
  );
  // Keep filtering, totals and CSV on all rows. Mount large detail tables in
  // batches so the first result and the retry controls stay responsive.
  const [rowLimit, setRowLimit] = useState(100);
  const moreRows = useRef<HTMLTableRowElement>(null);
  const hasMore = rowLimit < filtered.length;
  useEffect(() => {
    if (
      !active ||
      !hasMore ||
      !moreRows.current ||
      typeof IntersectionObserver === 'undefined'
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting))
          setRowLimit((n) => n + 100);
      },
      {
        root: moreRows.current.closest('[data-slot="table-container"]'),
        rootMargin: '400px 0px',
      },
    );
    observer.observe(moreRows.current);
    return () => observer.disconnect();
  }, [active, hasMore, rowLimit]);
  const campaigns = useMemo(
    () => (selectedCampaign ? filtered.filter((r) => r.campaignId) : []),
    [filtered, selectedCampaign],
  );
  const selectedIndex = campaigns.findIndex(
    (r) => r.key === selectedCampaign?.key,
  );
  const accountMap = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const item of metaEntities) {
      if (!item.campaignId || !item.accountId) continue;
      const account = item.accountId.replace(/^act_/, '');
      const old = map.get(item.campaignId);
      map.set(
        item.campaignId,
        old === undefined || old === account ? account : null,
      );
    }
    return map;
  }, [metaEntities]);
  const detailRows = useMemo(
    () =>
      filtered.slice(0, rowLimit).map((row) => {
        const product = products.find(
          (p) => p.appId === row.appId && p.channel === row.media,
        );
        return (
          <TableRow
            key={row.key}
            className={badRows.has(row) ? 'bg-red-50/40' : ''}
          >
            <TableCell
              className={`sticky left-0 z-10 w-[300px] min-w-[300px] max-w-[300px] border-r ${badRows.has(row) ? 'bg-red-50' : 'bg-white'}`}
            >
              <QuickActions
                row={row}
                designer={designer}
                productId={product?.productId}
                scope={{
                  appId: row.appId
                    ? String(row.appId)
                    : trendScope?.appId || '',
                  media: row.media === '全部渠道' ? loadedMedia : row.media,
                  start: days[0].date,
                  end: days[days.length - 1].date,
                  buyer: row.buyer,
                  account:
                    row.campaignId &&
                    row.media.toLowerCase().startsWith('facebook')
                      ? (accountMap.get(row.campaignId) ?? undefined)
                      : undefined,
                }}
                copy={setCopied}
                show={(length) => {
                  setHistoryLength(length);
                  setSelectedCampaign(row);
                }}
              />
              {row.campaignId && reportLevels.includes('campaigns') ? (
                <button
                  title={row.label}
                  className="line-clamp-2 whitespace-normal break-all text-left font-medium text-blue-700 hover:underline"
                  onClick={() => {
                    setHistoryLength(7);
                    setSelectedCampaign(row);
                  }}
                >
                  {row.label}
                </button>
              ) : (
                <p
                  title={row.label}
                  className="line-clamp-2 whitespace-normal break-all font-medium"
                >
                  {reportLevels.length === 1 && reportLevels[0] === 'channels'
                    ? channelLabel(row.label)
                    : row.label}
                </p>
              )}
              <p className="mt-1 text-xs text-slate-500">
                {row.appName} · {channelLabel(row.media)}
              </p>
              {row.campaignName && row.campaignName !== row.label && (
                <button
                  onClick={() => {
                    setHistoryLength(7);
                    setSelectedCampaign(row);
                  }}
                  className="block max-w-96 whitespace-normal break-words text-left text-xs text-blue-600 hover:underline"
                >
                  {row.campaignName}
                </button>
              )}
              {row.missingDays > 0 && (!designer || row.spend === null) && (
                <Badge variant="outline" className="mt-2 text-amber-700">
                  {row.spend === null
                    ? '投放数据未返回'
                    : reportLevels.includes('adgroups')
                      ? '广告组不支持 D0'
                      : '当前 D0 未返回'}
                </Badge>
              )}
            </TableCell>
            {columns.map((c) => {
              const signal = biMetricSignal(row, c.key, standardFor);
              return (
                <TableCell
                  key={c.key}
                  style={styles.get(c.key)}
                  onDoubleClick={() => {
                    if (row[c.key] != null)
                      void copyValue(String(row[c.key])).then(setCopied);
                  }}
                  title={signal.label}
                  className={`whitespace-nowrap text-right tabular-nums ${signal.state === 'bad' ? 'bg-red-50 font-semibold text-red-700' : signal.state === 'good' ? 'bg-emerald-50 font-semibold text-emerald-700' : ''}`}
                >
                  {number(row[c.key] as number | null, c.decimals)}
                  {signal.state !== 'unknown' && (
                    <span className="block text-[10px] font-normal">
                      {signal.label}
                    </span>
                  )}
                </TableCell>
              );
            })}
            <TableCell>
              {designer ? (
                <span className="text-xs text-slate-400">只读</span>
              ) : product?.productId ? (
                <Link
                  className="inline-flex items-center gap-1 whitespace-nowrap text-blue-600"
                  to={`/products/${product.productId}${row.campaignId ? `?campaignId=${encodeURIComponent(row.campaignId)}` : ''}`}
                >
                  进入决策中心
                  <ArrowRight className="size-3" />
                </Link>
              ) : reportLevels.length === 1 &&
                reportLevels[0] === 'products' ? (
                <span className="text-xs text-slate-400">
                  请切换到渠道或系列维度
                </span>
              ) : reportLevels.length === 1 &&
                reportLevels[0] === 'channels' &&
                !appId ? (
                <span className="text-xs text-slate-400">
                  选择产品后查看决策
                </span>
              ) : (
                <span className="text-xs text-slate-400">请先同步产品</span>
              )}
            </TableCell>
          </TableRow>
        );
      }),
    [
      filtered,
      days,
      trendScope,
      loadedMedia,
      accountMap,
      rowLimit,
      products,
      badRows,
      reportLevels,
      columns,
      styles,
      standardFor,
      designer,
      appId,
    ],
  );
  const dataTime = days
    .map((day) => day.daily.updatedAt)
    .filter(Boolean)
    .sort()[0];
  const sourceLabels = { daily: '投放', revenue: 'D0 收入', events: 'D0 事件' };
  const visibleParts = designer ? (['daily'] as const) : BI_SOURCES;
  const staleSources = visibleParts.filter((key) =>
    days.some((day) => day[key].state === 'stale'),
  );
  const failedSources = visibleParts.filter((key) =>
    days.some(
      (day) =>
        failedDates.includes(day.date) &&
        ['missing', 'stale'].includes(day[key].state),
    ),
  );
  const issues = days.flatMap((day) =>
    day.requestError
      ? [`${day.date} · 报表：${day.requestError}`]
      : visibleParts.flatMap((key) =>
          day[key].message
            ? [`${day.date} · ${sourceLabels[key]}：${day[key].message}`]
            : [],
        ),
  );
  const exportCsv = () => {
    const cell = (v: unknown) =>
      `"${String(v ?? '')
        .replace(/^[=+@-]/, "'$&")
        .replace(/"/g, '""')}"`;
    const csv = [
      [
        '产品',
        '渠道',
        '对象',
        ...columns.map((c) => c.label),
        '缺少指标的天数',
      ],
      ...filtered.map((r) => [
        r.appName,
        r.media,
        r.label,
        ...columns.map((c) => r[c.key]),
        r.missingDays,
      ]),
    ]
      .map((r) => r.map(cell).join(','))
      .join('\r\n');
    const url = URL.createObjectURL(
      new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = `paid-growth-${days[0]?.date}-${days.at(-1)?.date}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="mx-auto max-w-[1540px] space-y-5 px-5 py-7 lg:px-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="mb-2 flex items-center gap-2 text-xs font-semibold text-blue-600">
            <Database className="size-4" />
            PAID GROWTH BI
          </p>
          <h1 className="text-2xl font-semibold">投放数据</h1>
          <p className="mt-2 text-sm text-slate-500">
            先看数据，再进入产品决策。共用 Doris
            与现有登录；此页只读，不修改广告。
          </p>
        </div>
        {!designer && (
          <AlertDialog
            open={active && overlay === 'sync'}
            onOpenChange={(open) => setOverlay(open ? 'sync' : undefined)}
          >
            <AlertDialogTrigger asChild>
              <Button variant="outline" disabled={syncing}>
                同步有投放的产品
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  将最近 30 天有消耗的产品接入决策中心？
                </AlertDialogTitle>
                <AlertDialogDescription>
                  按 Doris 产品 ID
                  和渠道分别建档，保留现有产品、规则及历史。不复制 Wingslite
                  达标线；新产品需在指标库配置标准，再抓取决策快照。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    setSyncing(true);
                    void syncBiProducts()
                      .then((p) => {
                        productRevision.current++;
                        catalogs.options.invalidate();
                        setProducts(p);
                        void refreshStandards(true);
                        setNotice(
                          '产品已同步。新产品共用完整决策功能，请先配置各自指标标准。',
                        );
                      })
                      .catch((e) => setError(errorText(e)))
                      .finally(() => setSyncing(false));
                  }}
                >
                  确认同步
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </header>
      {error && (
        <div
          role="alert"
          className="rounded-xl bg-red-50 p-4 text-sm text-red-700"
        >
          {error}
        </div>
      )}
      {standardsNotice}
      {notice && (
        <div
          role="status"
          className="rounded-xl bg-blue-50 p-4 text-sm text-blue-700"
        >
          {notice}
        </div>
      )}
      {copied && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 z-50 rounded bg-slate-900 px-4 py-2 text-sm text-white"
        >
          {copied}
        </div>
      )}
      <section className="space-y-4 rounded-2xl border bg-white p-5">
        <div className="flex items-center justify-between gap-2">
          <SavedViews
            storage={pref}
            value={currentView}
            busy={busy}
            apply={(v) => {
              const range = dates(v);
              setStart(range.from);
              setEnd(range.to);
              setQuickPreset(v.preset);
              setAppId(v.appId);
              setMedia(v.media);
              setLevels(v.levels);
              setSort(v.sort);
              setAscending(v.asc);
              setBadFirst(v.badFirst);
              setSearch('');
              setMetaFilter(null);
              setBadOnly(false);
              setCollapsed(false);
            }}
          />
          <button
            className="shrink-0 text-xs text-blue-700"
            onClick={() => setCollapsed(!collapsed)}
          >
            {collapsed ? '展开筛选' : '收起筛选'}
          </button>
        </div>
        {!collapsed && (
          <>
            <p className="text-xs text-slate-500">
              展示 Doris 当前已入库数据，源头可能延迟；不是广告平台实时直连。
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-52 space-y-1">
                <label className="block text-xs font-medium text-slate-500">
                  产品（可选）
                </label>
                <Select
                  value={appId || 'all'}
                  open={active && overlay === 'product'}
                  onOpenChange={(open) =>
                    setOverlay(open ? 'product' : undefined)
                  }
                  onValueChange={(value) => {
                    const nextAppId = value === 'all' ? '' : value;
                    if (nextAppId !== appId) setMellowScope(null);
                    setAppId(nextAppId);
                    setMedia((current) =>
                      !current ||
                      products.some(
                        (product) =>
                          (!nextAppId || String(product.appId) === nextAppId) &&
                          product.channel === current,
                      )
                        ? current
                        : '',
                    );
                  }}
                  disabled={busy}
                >
                  <SelectTrigger aria-label="产品">
                    <SelectValue placeholder="选择产品" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部产品</SelectItem>
                    {[
                      ...new Map(products.map((p) => [p.appId, p])).values(),
                    ].map((p) => (
                      <SelectItem key={p.appId} value={String(p.appId)}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-40 space-y-1">
                <label className="block text-xs font-medium text-slate-500">
                  渠道（可选）
                </label>
                <Select
                  value={media || 'all'}
                  open={active && overlay === 'channel'}
                  onOpenChange={(open) =>
                    setOverlay(open ? 'channel' : undefined)
                  }
                  onValueChange={(value) => {
                    setMedia(value === 'all' ? '' : value);
                  }}
                  disabled={busy}
                >
                  <SelectTrigger aria-label="渠道">
                    <SelectValue placeholder="选择渠道" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部渠道</SelectItem>
                    {availableMedia.map((m) => (
                      <SelectItem key={m} value={m}>
                        {channelLabel(m)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-500">
                  日期范围
                </label>
                <DateRangeFilter
                  active={active}
                  from={start}
                  to={end}
                  disabled={busy}
                  change={(range) => {
                    setStart(range.from);
                    setEnd(range.to);
                    setQuickPreset(null);
                  }}
                />
              </div>
              <Button
                disabled={busy || !validSelection}
                onClick={() => void load()}
              >
                {busy ? '读取中…' : '查询数据'}
              </Button>
              <Button
                variant="outline"
                disabled={busy || !validSelection}
                onClick={() => void load(true)}
              >
                <RefreshCw className="mr-2 size-4" />
                重新拉取
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-1 text-xs text-slate-500">快捷日期</span>
              {(
                [
                  ['today', '今天'],
                  ['yesterday', '昨天'],
                  ['thisWeek', '本周'],
                  ['lastWeek', '上周'],
                ] as const
              ).map(([preset, label]) => (
                <Button
                  key={preset}
                  size="sm"
                  variant={quickPreset === preset ? 'default' : 'outline'}
                  aria-pressed={quickPreset === preset}
                  disabled={busy || !validSelection}
                  onClick={() => {
                    const range = paidGrowthQuickRange(preset);
                    setStart(range.from);
                    setEnd(range.to);
                    setQuickPreset(preset);
                  }}
                >
                  {label}
                </Button>
              ))}
              {!validSelection && (
                <span className="text-xs text-slate-500">
                  所选渠道不在当前产品范围内
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {BI_VIEW_LEVELS.map((key) => (
                <Button
                  key={key}
                  size="sm"
                  disabled={busy || !validSelection}
                  variant={levels.includes(key) ? 'default' : 'ghost'}
                  aria-pressed={levels.includes(key)}
                  onClick={() => {
                    setLevels((current) =>
                      current.includes(key)
                        ? current.length === 1
                          ? current
                          : current.filter((item) => item !== key)
                        : BI_VIEW_LEVELS.filter(
                            (item) => current.includes(item) || item === key,
                          ),
                    );
                  }}
                >
                  {BI_LEVELS[key]}
                </Button>
              ))}
              <span className="ml-auto self-center text-xs text-slate-500">
                可组合多个维度；确认后点击查询数据 · 不自动预取其他维度 · 最多
                31 天
              </span>
            </div>
          </>
        )}
      </section>
      {!designer && reportLevels.includes('campaigns') && (
        <CampaignMetaFilters
          items={[...campaignMeta.values()]}
          value={metaFilter}
          onChange={(value) => {
            setMetaFilter(value);
          }}
        />
      )}
      {busy && (
        <p role="status" className="text-sm text-blue-600">
          {progress} · 保留同范围已加载数据{' '}
          <button className="ml-2 underline" onClick={stopTask}>
            停止等待
          </button>
        </p>
      )}
      {days.length > 0 && (
        <div className="flex flex-wrap items-center gap-4 rounded-xl border bg-white px-4 py-3 text-xs">
          <span className="text-emerald-700">
            {
              days.filter((d) =>
                visibleParts.every((k) =>
                  ['cached', 'fresh'].includes(d[k].state),
                ),
              ).length
            }{' '}
            天完整
          </span>
          <span className="text-amber-700">
            {
              days.filter((d) =>
                visibleParts.some((k) => d[k].state === 'stale'),
              ).length
            }{' '}
            天含旧值
          </span>
          <span className="text-red-700">
            {
              days.filter((d) =>
                visibleParts.some((k) => d[k].state === 'missing'),
              ).length
            }{' '}
            天缺失
          </span>
          {dataTime && (
            <p className="text-xs text-slate-500">
              表中消耗最早抓取于{' '}
              {new Date(dataTime).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
              })}
            </p>
          )}
          {!busy && loadedScope === queryScope && failedDates.length > 0 && (
            <Button
              variant="outline"
              onClick={() =>
                void load(true, levels, { from: start, to: end }, true)
              }
            >
              {failedDates.length} 天未更新 · 仅补齐缺失
              {retryRef.current ? ' · 稍后自动重试一次' : ''}
              {failedSources.length
                ? `（${failedSources.map((key) => sourceLabels[key]).join('、')}）`
                : ''}
            </Button>
          )}
        </div>
      )}
      {loadedScope && loadedScope !== queryScope && (
        <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">
          筛选已变化，下方仍显示 {loadedScope}，请点击查询数据。
        </p>
      )}
      {!designer && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-white px-4 py-3">
          {comparison.controls}
          <PageLinks
            scope={{ appId, media, start: dayKey(start), end: dayKey(end) }}
          />
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {[
          ['消耗 ($)', displayedSpend],
          ['Adjust 安装', summary.installs],
          ['当前 D0 收入 ($)', summary.revenue],
          ['当前 D0 ROAS (%)', summary.d0Roas],
          [
            'Adjust CPI ($)',
            summary.installs && summary.spend !== null
              ? summary.spend / summary.installs
              : null,
          ],
        ]
          .filter((_, index) => !designer || index < 2)
          .map(([label, value], index) => (
            <section
              key={String(label)}
              className="rounded-2xl border bg-white p-5"
            >
              <p className="text-sm text-slate-500">
                {label === '消耗 ($)'
                  ? `${label} · ${loadedMedia ? channelLabel(loadedMedia) : '全部渠道'}`
                  : label}
              </p>
              <p className="mt-2 text-2xl font-semibold tabular-nums">
                {number(value as number | null)}
              </p>
              {comparison.line(index)}
              <p className="mt-1 text-xs text-slate-400">
                {busy
                  ? '读取尚未完成，当前为已返回范围'
                  : `${days.length} 天 · ${rows.length} 个对象`}
              </p>
            </section>
          ))}
      </div>
      {mellowSharing &&
        appId === '3' &&
        (mellowScope ? (
          <MellowSharedRoas {...mellowScope} />
        ) : (
          <section className="rounded-2xl border bg-white p-5">
            <h2 className="font-semibold">Mellow iOS · 含自然量 D0 ROAS</h2>
            <p className="mt-2 text-sm text-slate-500">
              点击上方查询数据后自动加载，包含自然量与全部渠道；无需单独同步。
            </p>
          </section>
        ))}
      <BiTrend
        scope={trendScope}
        detailDays={days}
        detailLoading={busy}
        target={trendTarget === undefined ? null : trendTarget * 100}
        wings={products.some(
          (p) =>
            String(p.appId) === trendScope?.appId &&
            /wings\s*lite/i.test(p.name),
        )}
      />
      {issues.length > 0 && (
        <details className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <summary className="cursor-pointer font-medium">
            {issues.length} 项数据提示 ·
            旧缓存、缺失与不支持维度不会伪装成完整数据
          </summary>
          <ul className="mt-3 max-h-48 space-y-2 overflow-y-auto">
            {issues.map((issue, i) => (
              <li key={i}>{issue}</li>
            ))}
          </ul>
        </details>
      )}
      {days.length > 0 && (
        <details className="rounded-2xl border bg-white p-4">
          <summary className="cursor-pointer font-semibold">
            每日数据与完整性 · 查看详情
          </summary>
          {!busy &&
            loadedScope === queryScope &&
            failedDates.map((d) => (
              <button
                key={d}
                className="mr-3 py-2 text-xs text-blue-700"
                onClick={() =>
                  void load(true, levels, { from: start, to: end }, true, d)
                }
              >
                重试 {d}
              </button>
            ))}
          <div className="max-h-72 overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>数据日</TableHead>
                  <TableHead>
                    {designer ? '投放数据' : '投放 / D0 收入 / 事件'}
                  </TableHead>
                  <TableHead className="text-right">
                    消耗 ($) ·{' '}
                    {loadedMedia ? channelLabel(loadedMedia) : '全部渠道'}
                  </TableHead>
                  <TableHead className="text-right">Adjust 安装</TableHead>
                  <TableHead className="text-right">Adjust CPI ($)</TableHead>
                  <TableHead>上次成功抓取（北京时间）</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...days].reverse().map((day) => (
                  <PaidGrowthDailyRow
                    key={day.date}
                    day={day}
                    media={loadedMedia}
                    designer={designer}
                  />
                ))}
              </TableBody>
            </Table>
          </div>
        </details>
      )}
      <section className="overflow-hidden rounded-2xl border bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
          <div>
            <h2 className="font-semibold">
              {reportLevels.map((item) => BI_LEVELS[item]).join(' / ')}明细
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              {days[0]?.date || '尚未查询'}{' '}
              {days.length > 1 ? `～ ${days.at(-1)?.date}` : ''} ·{' '}
              {filtered.length} 条 · 横向滚动查看全部指标
              {hiddenCount > 0 &&
                ` · 已隐藏 ${hiddenCount} 个经校验无消耗的系列`}
            </p>
          </div>
          <div className="flex gap-2">
            {controls}
            <Button variant="outline" onClick={() => setWide((v) => !v)}>
              {wide ? '恢复高度' : '展开表格'}
            </Button>
            <Input
              aria-label="搜索明细"
              placeholder="搜索名称 / 系列 / 渠道"
              className="max-w-64"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
              }}
            />
            <Button
              variant="outline"
              disabled={busy || !rows.length || issues.length > 0}
              onClick={exportCsv}
            >
              <Download className="mr-2 size-4" />
              CSV
            </Button>
          </div>
        </div>
        {busy && (
          <p role="status" className="px-5 pb-3 text-sm text-blue-600">
            {progress}。本次查询完成前，明细可能仍显示上次结果。
          </p>
        )}
        {staleSources.length > 0 && (
          <p role="status" className="px-5 pb-3 text-sm text-amber-700">
            {staleSources.map((key) => sourceLabels[key]).join('、')}{' '}
            正在显示旧缓存。各项成功抓取时间见「每日数据与完整性」。
            {!designer &&
              staleSources.some((key) => key !== 'events') &&
              '请点击「重新拉取」更新消耗和 D0 收入后查看明细 ROAS。'}
          </p>
        )}
        {designer && (
          <p className="border-t px-5 py-3 text-xs text-slate-500">
            设计只读：仅展示本人 Doris Key
            授权范围内的投放数据；不查询或展示收入、D0 ROAS 和收入事件。
          </p>
        )}
        {!designer && (
          <div className="flex flex-wrap items-center gap-3 border-t px-5 py-3 text-xs">
            <Button
              variant={badFirst ? 'default' : 'outline'}
              size="sm"
              onClick={() => {
                setBadFirst(!badFirst);
              }}
            >
              不达标优先
            </Button>
            <Button
              disabled={!standards.length}
              variant={badOnly && standards.length ? 'default' : 'outline'}
              size="sm"
              onClick={() => {
                setBadOnly(!badOnly);
              }}
            >
              仅看不达标（{badRows.size}）
            </Button>
            <span className="text-red-700">红：未达产品标准</span>
            <span className="text-emerald-700">绿：达到标准（含等于）</span>
            <span className="text-slate-500">
              灰：未设标准/缺数。当前 D0
              为抓取时数据，非成熟结论；筛选仅影响明细。
            </span>
          </div>
        )}
        <div>
          <Table
            containerClassName={
              wide ? 'max-h-[86vh] overflow-auto' : 'max-h-[65vh] overflow-auto'
            }
            className={
              'w-max border-separate border-spacing-0 ' +
              (compact ? '[&_td]:py-1 [&_td]:text-xs' : '')
            }
          >
            <TableHeader className="sticky top-0 z-30 bg-slate-50">
              <TableRow>
                <TableHead className="sticky left-0 z-20 w-[300px] min-w-[300px] max-w-[300px] bg-slate-50">
                  对象 / 产品 / 渠道
                </TableHead>
                {columns.map((c) => (
                  <TableHead
                    key={c.key}
                    style={styles.get(c.key)}
                    className="relative whitespace-normal text-right"
                  >
                    {resize(c)}
                    <button
                      className="py-3"
                      onClick={() => {
                        setAscending(sort === c.key ? !ascending : false);
                        setSort(c.key);
                      }}
                    >
                      {c.label}
                      {sort === c.key ? (ascending ? ' ↑' : ' ↓') : ''}
                    </button>
                  </TableHead>
                ))}
                <TableHead className="min-w-32">
                  {designer ? '访问模式' : '决策入口'}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {detailRows}
              {hasMore && (
                <TableRow ref={moreRows}>
                  <TableCell colSpan={columns.length + 2}>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setRowLimit((n) => n + 100)}
                    >
                      继续显示明细（{rowLimit} / {filtered.length}）
                    </Button>
                  </TableCell>
                </TableRow>
              )}
              {!filtered.length && (
                <TableRow>
                  <TableCell
                    colSpan={14}
                    className="py-14 text-center text-slate-500"
                  >
                    {busy
                      ? '正在读取 Doris…'
                      : days.length
                        ? '当前范围无可显示记录；请检查上方查询状态，空结果不等于零消耗。'
                        : '选择产品、日期和查看维度后，点击“查询数据”。'}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div className="flex items-center justify-between border-t p-3 text-xs text-slate-500">
          <span>
            全部 {filtered.length} 条 · 无需翻页 · 表头与首列固定 ·
            点击广告系列查看归属和趋势
          </span>
        </div>
      </section>
      {active && selectedCampaign && (
        <BiCampaignDetail
          key={`${historyLength}:${selectedCampaign.appId}:${selectedCampaign.media}:${selectedCampaign.campaignId}:${days.at(-1)?.date}:${role}`}
          previous={
            selectedIndex > 0
              ? () => setSelectedCampaign(campaigns[selectedIndex - 1])
              : undefined
          }
          next={
            selectedIndex >= 0 && selectedIndex < campaigns.length - 1
              ? () => setSelectedCampaign(campaigns[selectedIndex + 1])
              : undefined
          }
          length={historyLength}
          changeLength={setHistoryLength}
          row={selectedCampaign}
          detailDays={days}
          entities={metaEntities}
          endDate={days.at(-1)?.date || format(end, 'yyyy-MM-dd')}
          productId={
            designer
              ? undefined
              : products.find(
                  (p) =>
                    p.appId === selectedCampaign.appId &&
                    p.channel === selectedCampaign.media,
                )?.productId
          }
          onClose={() => setSelectedCampaign(null)}
        />
      )}
      {!designer && (
        <details className="rounded-xl border bg-white p-4 text-sm text-slate-600">
          <summary className="cursor-pointer font-medium">
            指标口径与决策页的关系
          </summary>
          <div className="mt-3 space-y-2">
            <p>
              Adjust CPI = 消耗 / Adjust 安装，与决策页一致。媒体 CPI
              单独展示，不能混用。买量 CPM = 消耗 / 展示 × 1000，不是产品变现
              eCPM。
            </p>
            <p>
              本页 D0 = 查询时已入库 D0 收入 /
              全部媒体消耗（含未完成观察期的数据）；决策页 cohort D0
              可能使用匹配 cohort 消耗，分母不同，不应直接判定为数据错误。今日
              数据可能继续回补，不用于直接判定达标。未返回保持空值，不当作零。
            </p>
            <p>
              收入事件数不是付费人数；广告组不具备 cohort 归因，故不展示推算
              D0。CPA、次留、IPU 和变现 eCPM
              需独立可靠数据源，不能从现有字段强行计算。
            </p>
            <p>
              此页查询缓存不会替代决策快照。进入产品页按原流程抓取、分析、人工确认；不同产品不共享达标线。
            </p>
          </div>
        </details>
      )}
    </div>
  );
}
