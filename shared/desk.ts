import type { BiRow } from './paid-growth.interface';
export type Audit = {
  appId: number;
  spend: number;
  revenue: number | null;
  at: string;
  warning?: string;
  d7: number | null;
};
export type Baseline = Pick<
  BiRow,
  'key' | 'spend' | 'cpi' | 'installs' | 'd0Roas'
>;
export type Desk = {
  baseline?: Baseline[];
  date: string;
  updatedAt?: string;
  incomeAt?: string;
  stale: boolean;
  rows: BiRow[];
  audit: Audit[];
  extras: {
    name: string;
    id: string;
    level: string;
    appId: number;
    media: string;
  }[];
};
export function reconcile(rows: BiRow[], a: Audit, stale: boolean) {
  const product = rows.filter((r) => r.appId === a.appId);
  const sum = (field: 'spend' | 'revenue') =>
    product.length && product.every((r) => r[field] !== null)
      ? product.reduce((n, r) => n + r[field]!, 0)
      : null;
  const spend = sum('spend'),
    revenue = sum('revenue');
  const diff = (x: number, y: number) => Math.abs(x - y) > 0.010001;
  return {
    spend,
    revenue,
    paidRoas:
      spend && spend > 0 && revenue !== null ? (100 * revenue) / spend : null,
    cohortRoas:
      a.spend > 0 && a.revenue !== null ? (100 * a.revenue) / a.spend : null,
    status: stale
      ? '投放快照缺失或过期'
      : a.warning ||
        (spend === null || revenue === null || a.revenue === null
          ? '缺数或 D0 未成熟'
          : diff(spend, a.spend) || diff(revenue, a.revenue)
            ? '金额有差异'
            : '金额一致'),
  };
}
export function detect(row: BiRow, prior?: Baseline) {
  const issues: string[] = [];
  if ((row.spend ?? 0) < 100) return issues;
  if (row.revenue === 0) issues.push('消耗 ≥ $100，D0 收入为 0');
  if (!prior || (prior.spend ?? 0) < 100) return issues;
  if (row.spend! > prior.spend! * 1.5) issues.push('消耗上涨超过 50%');
  if (prior.d0Roas && row.d0Roas !== null && row.d0Roas < prior.d0Roas * 0.7)
    issues.push('D0 ROAS 下降超过 30%');
  if (
    (row.installs ?? 0) >= 10 &&
    (prior.installs ?? 0) >= 10 &&
    prior.cpi &&
    row.cpi !== null &&
    row.cpi > prior.cpi * 1.25
  )
    issues.push('CPI 上涨超过 25%');
  return issues;
}
export type BalancePoint = { date: string; value: number };
export function trackBalance(
  previous: BalancePoint[] | undefined,
  at: number,
  value: number | null,
) {
  const date = new Date(at + 28800000).toISOString().slice(0, 10);
  const points = (previous || []).filter(
    (p) =>
      p.date <= date && Date.parse(date) - Date.parse(p.date) < 30 * 86400000,
  );
  if (value === null || !Number.isFinite(value)) return points;
  return [...points.filter((p) => p.date !== date), { date, value }];
}
export function topUp(days: number, left: number | null, average?: number) {
  return left !== null && average && average > 0
    ? Math.max(0, days * average - left)
    : null;
}
