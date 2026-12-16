export type SpendPoint = { at: number; spent: number };
export type SpendHistory = Record<
  string,
  { scope: string; points: SpendPoint[] }
>;
const hour = 3600000;
export function recordSpend(
  history: SpendHistory,
  id: string,
  scope: string,
  at: number,
  spent: number,
) {
  if (
    !/^\d+$/.test(id) ||
    !Number.isFinite(at) ||
    !Number.isFinite(spent) ||
    spent < 0
  )
    return;
  const prior = history[id];
  const last = prior?.points.at(-1);
  const points =
    prior?.scope === scope && last && spent >= last.spent && at >= last.at
      ? prior.points.filter((p) => at - p.at <= 74 * hour)
      : [];
  const base = points
    .filter((p) => at - p.at >= 70 * hour)
    .sort(
      (a, b) =>
        Math.abs(at - a.at - 72 * hour) - Math.abs(at - b.at - 72 * hour),
    )[0];
  if (
    points.length &&
    Math.floor(points[points.length - 1].at / hour) === Math.floor(at / hour)
  )
    points.pop();
  points.push({ at, spent });
  history[id] = { scope, points };
  if (base && spent > base.spent)
    return ((spent - base.spent) * 24 * hour) / (at - base.at);
}
export type RiskInput = {
  trend?: import('./desk').BalancePoint[];
  left: number | null;
  currency: string;
  average?: number;
  owner?: string;
  failed?: boolean;
  unlimited?: boolean;
  reminder?: boolean;
  updated?: string;
};
export function balanceRisk(input: RiskInput, now = Date.now()) {
  const { left, currency, average, failed, unlimited, reminder, updated } =
    input;
  const stale =
    !updated ||
    !Number.isFinite(Date.parse(updated)) ||
    now - Date.parse(updated) > 20 * 3600000;
  const days =
    !failed && !stale && !unlimited && left !== null && average && average > 0
      ? Math.max(0, left) / average
      : null;
  const level = failed
    ? 'failed'
    : stale
      ? 'stale'
      : unlimited
        ? 'unlimited'
        : reminder ||
            (left !== null && left <= 0) ||
            (days !== null && days < 1)
          ? 'urgent'
          : days !== null
            ? days < 3
              ? 'low'
              : 'ok'
            : left === null
              ? 'unknown'
              : currency === 'USD' && left <= 100
                ? 'low'
                : 'waiting';
  const label = {
    failed: '抓取失败',
    stale: '数据过期',
    unlimited: '无上限',
    urgent: '即将耗尽',
    low: '余额不足',
    ok: '充足',
    unknown: '缺少额度',
    waiting: '待积累消耗',
  }[level];
  return { ...input, days, level, label };
}
export function balanceOwner(name: string) {
  return /(?:^|[^a-z0-9])(lzx|jsa|fjx)(?=$|[^a-z0-9])/i
    .exec(name)?.[1]
    ?.toLowerCase();
}
export type Risk = ReturnType<typeof balanceRisk>;
export function riskMatches(r: Risk, mode: string, user: string) {
  if (mode === 'mine') return r.owner?.toLowerCase() === user.toLowerCase();
  if (mode === 'unassigned') return !r.owner;
  return !mode || r.level === mode;
}
