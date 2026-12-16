import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import {
  pointBucket,
  compareValues,
  totalsFor,
  snapshotTime,
  shanghaiDate,
  type Totals,
} from '@shared/paid-comparison';
import type { BiDay } from '@shared/paid-growth.interface';
import { getBiDay } from '@/api/paid-growth';
import { useTask } from '@/components/WorkspaceTasks';

export function usePaidComparison(
  days: BiDay[],
  appId: string,
  media: string,
  ready: boolean,
) {
  const [status, setStatus] = useState('');
  const [mode, setMode] = useState('previous');
  const [error, setError] = useState('');
  const [result, setResult] = useState<ReturnType<typeof compareValues>>();
  const pending = useRef<AbortController | null>(null);
  const [period, setPeriod] = useState('');
  const cancel = () => {
    pending.current?.abort();
    pending.current = null;
    setStatus('');
  };
  useEffect(() => {
    setResult(undefined);
    setPeriod('');
    setStatus('');
    setError('');
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [days, media, appId, ready, mode]);
  async function run() {
    if (!ready || !days.length || pending.current) return;
    const ac = new AbortController();
    pending.current = ac;
    setError('');
    setResult(undefined);
    const offset =
      (mode === 'week' ? 7 : mode === 'day' ? 1 : days.length) * 86400000;
    const baseDates = days.map((d) =>
      new Date(Date.parse(d.date) - offset).toISOString().slice(0, 10),
    );
    const today = shanghaiDate(Date.now());
    const withToday = days.some((d) => d.date === today);
    setPeriod(
      baseDates[0] +
        (baseDates.length > 1 ? ' ～ ' + baseDates.at(-1) : '') +
        (withToday ? ' · 同时段（10 分钟）' : ''),
    );
    try {
      const sum: Totals = { spend: 0, installs: 0, revenue: 0 };
      for (let i = days.length - 1; i >= 0; i--) {
        const d = days[i],
          date = baseDates[i];
        const q = {
          date,
          appId,
          media,
          level: d.level,
          levels: d.levels?.join(','),
        };
        setStatus(
          '对比 ' + (days.length - i) + '/' + days.length + ' · ' + date,
        );
        let part: Totals;
        if (d.date === today) {
          const time = snapshotTime(d);
          if (time === null)
            throw Error('当前数据缺少抓取时间，暂不计算同期变化。');
          const { data } = await axios.get<{ totals: Totals | null }>(
            '/api/growth-decision/bi/intraday',
            {
              params: { ...q, at: time - offset },
              signal: ac.signal,
              timeout: 6000,
            },
          );
          if (!data.totals)
            throw Error('还没有该时段的历史快照，不能用全天数据代替。');
          part = data.totals;
        } else {
          const day =
            days.find((item) => item.date === date) ??
            (await getBiDay(q, ac.signal));
          part = totalsFor([day], media);
        }
        if (ac.signal.aborted) return;
        for (const key of ['spend', 'installs', 'revenue'] as const) {
          const a = sum[key],
            b = part[key];
          sum[key] = a === null || b === null ? null : a + b;
        }
      }
      const current = totalsFor(days, media);
      const partial = days.find((d) => d.date === today);
      if (
        partial &&
        pointBucket(Date.parse(partial.revenue.updatedAt || '')) !==
          pointBucket(Date.parse(partial.daily.updatedAt || ''))
      )
        current.revenue = null;
      setResult(compareValues(current, sum));
      if (sum.spend === null)
        setError('对比期消耗缺失或过期，未计算相关变化。');
    } catch (e) {
      if (!ac.signal.aborted)
        setError(e instanceof Error ? e.message : '对比暂不可用');
    } finally {
      if (pending.current === ac) {
        pending.current = null;
        setStatus('');
      }
    }
  }
  const stop = useTask(
    '/data?comparison=1',
    '投放环比',
    !!status,
    status,
    error,
    cancel,
    () => void run(),
  );
  const controls = (
    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
      <select
        aria-label="对比周期"
        className="rounded-lg border bg-white p-2"
        value={mode}
        disabled={!!status}
        onChange={(e) => setMode(e.target.value)}
      >
        <option value="previous">上一等长周期</option>
        <option value="week">上周同期</option>
        <option value="day">向前一天</option>
      </select>
      <button
        disabled={!ready}
        className="rounded-lg border bg-white px-3 py-2 text-blue-700 disabled:text-slate-400"
        onClick={status ? stop : () => void run()}
      >
        {status ? '停止对比' : '查看环比'}
      </button>
      <span>{status || period || '按报表范围对比，优先使用缓存'}</span>
      {result && <span>缺失、过期或基数为零的相对变化不计算</span>}
      {error && (
        <span role="status" className="text-amber-700">
          {error}
        </span>
      )}
    </div>
  );
  function line(i: number) {
    const item = result?.[i];
    if (!item) return null;
    const v = item.delta;
    return (
      <p className="mt-2 text-xs text-slate-500">
        对比期{' '}
        {item.prior === null
          ? '—'
          : item.prior.toFixed(2) + (i === 3 ? '%' : '')}{' '}
        ·{' '}
        <span
          className={
            v === null || v === 0
              ? ''
              : i === 0
                ? 'text-blue-700'
                : v > 0 !== (i === 4)
                  ? 'text-emerald-700'
                  : 'text-red-700'
          }
        >
          {v === null
            ? '不可比'
            : (v > 0 ? '↑ ' : v < 0 ? '↓ ' : '') +
              Math.abs(v).toFixed(2) +
              item.unit}
        </span>
      </p>
    );
  }
  return { controls, line };
}
