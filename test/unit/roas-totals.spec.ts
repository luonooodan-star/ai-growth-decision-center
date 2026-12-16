import { roasTotals, type RoasRow } from '@shared/roas-report';
function row(spend: number, revenue: number | null, complete = true): RoasRow {
  return {
    appId: 12,
    buyer: 'lzx',
    channel: 'tiktok',
    date: '2026-12-01',
    spend,
    days: Array.from({ length: 15 }, (_, i) =>
      i === 7 && revenue !== null
        ? { revenue, complete, declining: false }
        : null,
    ),
  };
}
it('weights D7 by eligible spend and excludes missing and immature rows from both sides', () => {
  const t = roasTotals([
    row(100, 40),
    row(300, 0),
    row(20, 10, false),
    row(40, null),
  ]);
  expect(t.spend).toBe(460);
  expect(t.days[7]).toMatchObject({
    count: 3,
    cost: 420,
    revenue: 50,
    matureCount: 2,
    matureRevenue: 40,
    matureCost: 400,
    maturePercent: 10,
  });
  expect(t.days[0].percent).toBeNull();
});
it('does not invent a mature ROAS when spend or observations are missing', () => {
  for (const rows of [[], [row(10, 5, false)], [row(0, 5)]])
    expect(roasTotals(rows).days[7].maturePercent).toBeNull();
});
