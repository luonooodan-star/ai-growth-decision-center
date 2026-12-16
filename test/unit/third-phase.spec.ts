import {
  recordSpend,
  balanceRisk,
  balanceOwner,
  riskMatches,
  type SpendHistory,
} from '@shared/balance-risk';
import {
  compareValues,
  pointBucket,
  shanghaiDate,
  snapshotTime,
} from '@shared/paid-comparison';
import {
  campaignHistoryDates,
  type BiDay,
} from '@shared/paid-growth.interface';

const now = Date.parse('2026-12-16T10:00:00+08:00');
const updated = new Date(now).toISOString();
const hour = 3600000;
test('averages cumulative spend over comparable hours only, not changes in remaining budget', () => {
  const h: SpendHistory = {};
  expect(recordSpend(h, '12', 'USD', now - 72 * hour, 100)).toBeUndefined();
  expect(recordSpend(h, '12', 'USD', now, 400)).toBe(100);
  expect(recordSpend(h, '13', 'USD', now, 900)).toBeUndefined();
  expect(recordSpend(h, '12', 'USD', now + hour, 30)).toBeUndefined();
  expect(h['12'].points).toHaveLength(1);
  expect(recordSpend(h, '12', 'EUR', now + 73 * hour, 200)).toBeUndefined();
  expect(recordSpend(h, '12', 'EUR', now + 100 * hour, 300)).toBeUndefined();
});
test('bounds manual samples and skips daily resets', () => {
  const h: SpendHistory = {};
  for (let i = 0; i < 400; i++)
    recordSpend(h, '12', 'USD', now + (i * hour) / 2, i);
  expect(h['12'].points.length).toBeLessThanOrEqual(75);
  expect(recordSpend(h, '12', 'USD', now + 200 * hour, 0)).toBeUndefined();
});
test('warns at one and three day boundaries without comparing unlike currencies', () => {
  const input = { updated, currency: 'USD', left: 99, average: 100 };
  expect(balanceRisk(input, now).level).toBe('urgent');
  expect(balanceRisk({ ...input, left: 100 }, now).level).toBe('low');
  expect(balanceRisk({ ...input, left: 300 }, now).level).toBe('ok');
  expect(balanceRisk({ ...input, average: undefined }, now).level).toBe('low');
  expect(
    balanceRisk({ ...input, average: undefined, currency: 'JPY' }, now).level,
  ).toBe('waiting');
  for (const override of [
    { unlimited: true },
    { failed: true },
    { left: null },
    { average: 0 },
    { updated: undefined },
  ])
    expect(balanceRisk({ ...input, ...override }, now).days).toBeNull();
  expect(balanceRisk(input, now + 21 * hour).level).toBe('stale');
});
test('matches only delimited owner aliases', () => {
  expect(balanceOwner('Mellow-iOS-LZX_01')).toBe('lzx');
  expect(balanceOwner('otherjsa')).toBeUndefined();
  const risk = balanceRisk(
    { currency: 'USD', left: 0, owner: 'fjx', updated },
    now,
  );
  expect(riskMatches(risk, 'mine', 'FJX')).toBe(true);
  expect(riskMatches(risk, 'unassigned', 'fjx')).toBe(false);
});
test('uses percentage points for ROAS and relative change for spend, installs and CPI', () => {
  const r = compareValues(
    { spend: 120, installs: 20, revenue: 36 },
    { spend: 100, installs: 10, revenue: 20 },
  );
  expect(r.map((i) => i.delta)).toEqual([20, 100, 80, 10, -40]);
  expect(
    compareValues(
      { spend: 1, installs: null, revenue: null },
      { spend: 0, installs: 0, revenue: 0 },
    ).every((i) => i.delta === null),
  ).toBe(true);
});
test('does not match a backfilled historical day as an intraday snapshot', () => {
  const day = { date: '2026-12-15', daily: { updatedAt: updated } } as BiDay;
  expect(snapshotTime(day)).toBeNull();
  expect(snapshotTime({ ...day, date: shanghaiDate(now) })).toBe(now);
  expect(pointBucket(now)).not.toBe(pointBucket(now + 600000));
  expect(campaignHistoryDates('2026-12-16', 30)[0]).toBe('2026-11-17');
  expect(campaignHistoryDates('2026-12-16')).toHaveLength(7);
});
