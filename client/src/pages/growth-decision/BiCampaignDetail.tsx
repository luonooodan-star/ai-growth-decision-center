import { useEffect, useMemo, useState } from 'react';
import { copyValue } from './PaidViews';
import { Link } from 'react-router-dom';
import {
  campaignHistoryDates,
  type BiDay,
  type BiPart,
  type BiRow,
} from '@shared/paid-growth.interface';
import type { MetaAdEntity } from '@shared/api.interface';
import { biRows } from '@shared/paid-growth';
import { adsetEvent } from '@shared/meta-targets';
import axios from 'axios';
import { getBiCampaignHistory } from '@/api/paid-growth';
import { Button } from '@/components/ui/button';
import { useAuthorization } from '@/components/AuthorizationContext';
import {
  Table,
  TableHeader,
  TableHead,
  TableRow,
  TableBody,
  TableCell,
} from '@/components/ui/table';

const available = (part?: BiPart) =>
  part?.state === 'fresh' || part?.state === 'cached';
const readable = (day: BiDay | undefined, designer: boolean) =>
  available(day?.daily) && (designer || available(day?.revenue));
const noEvents: BiPart = { rows: [], state: 'unsupported' };
function preferAvailable(page: BiPart, history: BiPart) {
  if (
    available(page) &&
    available(history) &&
    (history.updatedAt || '') > (page.updatedAt || '')
  )
    return history;
  if (available(page)) return page;
  if (available(history)) return history;
  return page.updatedAt &&
    (!history.updatedAt || page.updatedAt > history.updatedAt)
    ? page
    : history;
}
const display = (value: number | null | undefined) =>
  value == null
    ? '—'
    : value.toLocaleString('zh-CN', { maximumFractionDigits: 3 });

export function BiCampaignDetail({
  row,
  length,
  changeLength,
  detailDays,
  entities,
  endDate,
  productId,
  onClose,
  previous,
  next,
}: {
  row: BiRow;
  length: 7 | 30;
  changeLength: (length: 7 | 30) => void;
  detailDays: BiDay[];
  entities: MetaAdEntity[];
  endDate: string;
  productId?: string;
  onClose: () => void;
  previous?: () => void;
  next?: () => void;
}) {
  const [copy, setCopy] = useState('');
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  const { role } = useAuthorization();
  const designer = role === 'designer';
  const [history, setHistory] = useState<BiDay[]>([]);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [attempt, retry] = useState({ count: 0, force: false });
  const [loading, setLoading] = useState(false);
  const dates = useMemo(
    () => campaignHistoryDates(endDate, length),
    [endDate, length],
  );
  const pageDays = useMemo(() => {
    const select = (part: BiPart): BiPart => ({
      ...part,
      rows: part.rows.filter(
        (raw) =>
          String(raw.app_id) === String(row.appId) &&
          String(raw.campaign_id) === row.campaignId &&
          raw.media_source === row.media,
      ),
    });
    return new Map(
      detailDays
        .filter((day) => dates.includes(day.date))
        .map((day) => [
          day.date,
          {
            ...day,
            level: 'campaigns' as const,
            levels: undefined,
            daily: select(day.daily),
            revenue: designer ? noEvents : select(day.revenue),
            events: noEvents,
          },
        ]),
    );
  }, [detailDays, dates, row.appId, row.campaignId, row.media, designer]);
  const needsHistory = dates.some(
    (date) => !readable(pageDays.get(date), designer),
  );
  const matching = useMemo(
    () =>
      row.media.toLowerCase() === 'facebook'
        ? entities.filter((e) => e.campaignId === row.campaignId)
        : [],
    [entities, row.campaignId, row.media],
  );
  const accounts = [...new Set(matching.map((e) => e.accountId))];
  useEffect(() => {
    if ((!needsHistory && !attempt.count) || !row.campaignId) return;
    const abort = new AbortController();
    setLoading(true);
    setError('');
    setProgress('正在读取系列历史');
    const query = {
      window: length === 30 ? ('30' as const) : ('7' as const),
      endDate,
      appId: String(row.appId),
      media: row.media,
      campaignId: row.campaignId,
    };
    const load = async () => {
      if (attempt.force)
        return getBiCampaignHistory(
          { ...query, refresh: '1' },
          abort.signal,
          setProgress,
        );
      try {
        const cached = await getBiCampaignHistory(
          { ...query, cacheOnly: '1' },
          abort.signal,
        );
        if (abort.signal.aborted) return [];
        setHistory(cached);
        if (
          cached.length === dates.length &&
          cached.every((day) => readable(day, designer))
        )
          return cached;
      } catch (error) {
        if (
          abort.signal.aborted ||
          !axios.isAxiosError(error) ||
          error.response?.status === 401 ||
          error.response?.status === 403
        )
          throw error;
      }
      return getBiCampaignHistory(query, abort.signal, (message) => {
        if (!abort.signal.aborted) setProgress(message);
      });
    };
    void load()
      .then((days) => {
        if (!abort.signal.aborted) setHistory(days);
      })
      .catch((e: unknown) => {
        if (!abort.signal.aborted)
          setError(
            axios.isAxiosError(e)
              ? String(e.response?.data?.message || e.message)
              : e instanceof Error
                ? e.message
                : '系列历史读取失败',
          );
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [
    row.appId,
    row.media,
    row.campaignId,
    endDate,
    needsHistory,
    attempt,
    dates,
    designer,
  ]);
  const trend = dates.map((date) => {
    const page = pageDays.get(date);
    const fetched = history.find((day) => day.date === date);
    const day =
      page && fetched
        ? {
            ...page,
            daily: attempt.force
              ? fetched.daily
              : preferAvailable(page.daily, fetched.daily),
            revenue: attempt.force
              ? fetched.revenue
              : preferAvailable(page.revenue, fetched.revenue),
          }
        : page || fetched;
    const parts = designer ? [day?.daily] : [day?.daily, day?.revenue];
    return {
      date,
      ready: readable(day, designer),
      row: day && biRows([day])[0],
      updatedAt: day?.daily.updatedAt,
      error: parts
        .filter(
          (p) =>
            p &&
            !available(p) &&
            p.state !== 'unsupported' &&
            (!loading || p.updatedAt),
        )
        .map((p) => p?.message || '数据缺失或缓存过期')
        .join('；'),
      pending:
        !day ||
        parts.some((p) => p?.state === 'missing') ||
        (!designer && day.revenue.state === 'unsupported'),
    };
  });
  const ready = trend.filter((day) => day.ready).length;
  return (
    <aside
      role="dialog"
      aria-label="广告系列详情"
      className="fixed inset-y-0 right-0 z-50 w-[min(760px,100vw)] space-y-4 overflow-auto border-l bg-white p-5 shadow-2xl"
    >
      <div className="sticky -top-5 z-20 flex flex-wrap items-center gap-3 border-b bg-white py-3 text-sm text-blue-700">
        <button
          disabled={!previous}
          className="disabled:text-slate-300"
          onClick={previous}
        >
          ← 上一条
        </button>
        <button
          disabled={!next}
          className="disabled:text-slate-300"
          onClick={next}
        >
          下一条 →
        </button>
        <button
          onClick={() =>
            void copyValue(row.campaignName || row.label).then(setCopy)
          }
        >
          复制名称
        </button>
        {row.campaignId && (
          <button onClick={() => void copyValue(row.campaignId!).then(setCopy)}>
            复制 ID
          </button>
        )}
        <span role="status">{copy}</span>
        <button autoFocus className="ml-auto" onClick={onClose}>
          关闭 ×
        </button>
      </div>
      <div>
        <h2 className="break-all font-semibold">
          {row.campaignName || row.label}
        </h2>
        <p className="text-xs text-slate-500">
          归属与近 {length} 天历史数据 · 与投放明细口径一致，不生成分析结论
        </p>
      </div>
      <div className="grid gap-3 rounded-xl bg-slate-50 p-4 text-sm sm:grid-cols-2">
        <p>
          产品：{row.appName}（{row.appId}）
        </p>
        <p>渠道：{row.media}</p>
        <p className="break-all">Campaign ID：{row.campaignId || '未返回'}</p>
        <p className="break-all">
          Facebook Account ID：
          {row.media.toLowerCase() !== 'facebook'
            ? '不适用'
            : accounts.length === 1
              ? accounts[0]
              : accounts.length > 1
                ? '存在多个账户映射，尚未唯一确认'
                : '尚未同步账户归属'}
        </p>
      </div>
      {accounts.length === 1 && matching.some((e) => e.level === 'adset') && (
        <div className="max-h-40 overflow-auto rounded-xl border p-3 text-sm">
          <p className="mb-2 font-medium">广告组事件目标（当前 Meta 配置）</p>
          {matching
            .filter((e) => e.level === 'adset')
            .map((e) => (
              <p key={e.id} className="mb-2 break-all">
                {e.name} · {e.id} · {adsetEvent(e) || '事件名称未返回'}
                <span className="ml-2 text-xs text-slate-500">
                  同步于 {new Date(e.fetchedAt).toLocaleString('zh-CN')}
                </span>
              </p>
            ))}
        </div>
      )}
      <p className="text-xs text-slate-500">
        截至 {endDate} · 已读取 {ready}/{length} 天。
        {!designer && 'D0 为抓取时已入库数据。'}
        {loading && progress}
      </p>
      {error && (
        <p role="alert" className="text-sm text-amber-800">
          {error}
        </p>
      )}
      {!loading && (
        <div className="flex gap-2">
          {(error || (history.length > 0 && ready < length)) && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                retry((old) => ({ count: old.count + 1, force: false }))
              }
            >
              重试系列历史
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              retry((old) => ({ count: old.count + 1, force: true }))
            }
          >
            重新拉取近 {length} 天
          </Button>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {(designer ? (['spend'] as const) : (['spend', 'd0Roas'] as const)).map(
          (field) => {
            const values = trend.map((d) => d.row?.[field]);
            const max = Math.max(0.01, ...values.map((v) => v ?? 0));
            return (
              <div
                key={field}
                className="rounded-xl border p-3 text-xs text-slate-500"
              >
                近 {length} 天{field === 'spend' ? '消耗 ($)' : 'D0 ROAS (%)'}
                <div className="mt-2 flex h-24 gap-1 overflow-x-auto">
                  {values.map((v, i) => (
                    <div
                      key={trend[i].date}
                      className="flex min-w-9 flex-1 flex-col justify-end gap-1 text-center"
                      title={trend[i].date + ' · ' + display(v)}
                    >
                      <div className="flex h-14 items-end justify-center">
                        {v == null ? (
                          '—'
                        ) : (
                          <div
                            className={
                              'w-4 rounded-t ' +
                              (field === 'spend'
                                ? 'bg-blue-500'
                                : 'bg-teal-500')
                            }
                            style={{
                              height: Math.max(2, (v / max) * 100) + '%',
                            }}
                          />
                        )}
                      </div>
                      {trend[i].date.slice(5)}
                    </div>
                  ))}
                </div>
              </div>
            );
          },
        )}
      </div>
      <div className="flex gap-3 text-sm text-blue-700">
        <button onClick={() => changeLength(length === 7 ? 30 : 7)}>
          切换近 {length === 7 ? 30 : 7} 天
        </button>
        {!designer && accounts.length === 1 && (
          <Link
            to={
              '/balances?from=paid&channel=fb&account=' +
              encodeURIComponent(accounts[0].replace(/^act_/, ''))
            }
          >
            查看账户剩余额度
          </Link>
        )}
        {!designer &&
          row.campaignId &&
          row.media.toLowerCase() === 'facebook' && (
            <Link
              to={
                '/operations?campaignId=' + encodeURIComponent(row.campaignId)
              }
            >
              历史操作
            </Link>
          )}
      </div>
      <Table containerClassName="max-h-80 overflow-auto">
        <TableHeader className="sticky top-0 bg-slate-50">
          <TableRow>
            {[
              '日期',
              '消耗 ($)',
              '安装',
              'CPI ($)',
              'CTR (%)',
              'CPM ($)',
              'D0 ROAS (%)',
              '状态',
            ]
              .filter((h) => !designer || h !== 'D0 ROAS (%)')
              .map((h) => (
                <TableHead key={h}>{h}</TableHead>
              ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {trend.map((d) => (
            <TableRow key={d.date}>
              <TableCell>{d.date}</TableCell>
              {(['spend', 'installs', 'cpi', 'ctr', 'cpm', 'd0Roas'] as const)
                .filter((k) => !designer || k !== 'd0Roas')
                .map((k) => (
                  <TableCell key={k} className="tabular-nums">
                    {display(d.row?.[k])}
                  </TableCell>
                ))}
              <TableCell className="max-w-56 whitespace-normal text-xs text-slate-500">
                {d.error ||
                  (d.pending
                    ? loading
                      ? '等待读取'
                      : '历史未取得'
                    : !d.row
                      ? '当日未返回该系列记录'
                      : designer
                        ? d.row.spend === null
                          ? '投放数据未返回'
                          : '已返回'
                        : d.row.missingDays
                          ? '部分指标未返回'
                          : '已返回')}
                {d.updatedAt && (
                  <span className="block">
                    {new Date(d.updatedAt).toLocaleString('zh-CN')}
                  </span>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {!designer && (
        <Link
          className="mr-5 text-sm font-medium text-blue-700"
          to={
            '/adjustments?' +
            new URLSearchParams({
              appId: String(row.appId),
              media: row.media,
              campaign: row.campaignName || row.label,
            })
          }
        >
          查看广告调整 →
        </Link>
      )}
      {productId && (
        <Link
          className="text-sm font-medium text-blue-600"
          to={`/products/${productId}?campaignId=${encodeURIComponent(row.campaignId || '')}`}
        >
          进入决策中心，深入分析 →
        </Link>
      )}
    </aside>
  );
}
