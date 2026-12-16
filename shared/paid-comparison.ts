import type { BiDay } from './paid-growth.interface';
import { biSummary, biChannelSpend } from './bi-summary';
export type Totals = {
  spend: number | null;
  installs: number | null;
  revenue: number | null;
};
export function totalsFor(days: BiDay[], media: string): Totals {
  const summary = biSummary(days);
  const clean = (field: 'daily' | 'revenue') =>
    days.every((d) => ['cached', 'fresh'].includes(d[field].state));
  return {
    spend: clean('daily')
      ? media
        ? biChannelSpend(days, media)
        : summary.spend
      : null,
    installs: clean('daily') ? summary.installs : null,
    revenue: clean('revenue') ? summary.revenue : null,
  };
}
export function compareValues(a: Totals, b: Totals) {
  const ratio = (t: Totals) =>
    t.revenue !== null && t.spend !== null && t.spend > 0
      ? (100 * t.revenue) / t.spend
      : null;
  const cpi = (t: Totals) =>
    t.installs && t.spend !== null ? t.spend / t.installs : null;
  return [a.spend, a.installs, a.revenue, ratio(a), cpi(a)].map((now, i) => {
    const prior = [b.spend, b.installs, b.revenue, ratio(b), cpi(b)][i];
    const delta =
      now === null || prior === null
        ? null
        : i === 3
          ? now - prior
          : prior > 0
            ? (100 * (now - prior)) / prior
            : null;
    return { prior, delta, unit: i === 3 ? ' 个百分点' : '%' };
  });
}
export const shanghaiDate = (time: number) =>
  new Date(time + 8 * 3600000).toISOString().slice(0, 10);
export const pointBucket = (at: number) => Math.floor(at / 600000);
export function snapshotTime(day: BiDay) {
  const stamp = Date.parse(day.daily.updatedAt || '');
  return Number.isFinite(stamp) && shanghaiDate(stamp) === day.date
    ? stamp
    : null;
}
