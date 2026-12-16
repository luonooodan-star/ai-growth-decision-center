import { detect, reconcile, topUp, trackBalance } from '@shared/desk';
import type { BiRow } from '@shared/paid-growth.interface';
import { centerIdentity } from '@server/common/utils/center-identity';
import { DorisQueryGate } from '@server/modules/growth-decision/doris-query-gate';
import {
  health,
  maintenance,
} from '@server/modules/growth-decision/workspace-health';
import { RoasReportService } from '@server/modules/growth-decision/roas-report.service';
import { PaidGrowthService } from '@server/modules/growth-decision/paid-growth.service';
import { reportCycle } from '@server/modules/growth-decision/report-cache.service';

const row = {
  appId: 3,
  spend: 200,
  revenue: 10,
  installs: 20,
  cpi: 10,
  d0Roas: 5,
} as BiRow;
const audit = { appId: 3, spend: 200, revenue: 10, d7: null, at: '' };
test('audit compares the same app, distinguishes gaps, stale data and mismatches', () => {
  expect(reconcile([row, { ...row, appId: 12 }], audit, false)).toMatchObject({
    status: '金额一致',
    paidRoas: 5,
    cohortRoas: 5,
  });
  expect(reconcile([{ ...row, revenue: null }], audit, false).status).toContain(
    '缺数',
  );
  expect(reconcile([row], { ...audit, revenue: 0 }, false).status).toContain(
    '差异',
  );
  expect(reconcile([row], audit, true).status).toContain('过期');
  expect(reconcile([row], { ...audit, warning: '时区' }, false).status).toBe(
    '时区',
  );
});
test('alerts respect spend, missing income and sample size', () => {
  expect(detect({ ...row, revenue: null })).toEqual([]);
  expect(detect({ ...row, revenue: 0, spend: 50 })).toEqual([]);
  expect(detect({ ...row, revenue: 0 })).toHaveLength(1);
  expect(detect(row, { ...row, spend: 110, cpi: 5, d0Roas: 10 })).toHaveLength(
    3,
  );
  expect(detect(row, { ...row, cpi: 5, installs: 1 })).toEqual([]);
});
test('last successful daily amount survives missing reads, rolls at Shanghai midnight and expires', () => {
  const at = Date.parse('2026-12-10T15:59:00Z');
  const points = trackBalance(trackBalance([], at, 200), at + 1000, 0);
  expect(trackBalance(points, at + 2000, null)).toEqual([
    { date: '2026-12-10', value: 0 },
  ]);
  expect(trackBalance(points, at + 60000, 1)).toHaveLength(2);
  expect(trackBalance(points, at + 30 * 86400000, 3)).toHaveLength(1);
  expect(topUp(3, 200, 100)).toBe(100);
  expect(topUp(7, 900, 100)).toBe(0);
  expect(topUp(3, null, 100)).toBeNull();
});
test('cooldown isolates failed credentials and lets the caller recover', async () => {
  const gate = new DorisQueryGate();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(100000);
  try {
    for (let i = 0; i < 3; i++)
      await expect(
        gate.run(async () => {
          throw Error('ETIMEDOUT');
        }, 'a'),
      ).rejects.toThrow('ETIMEDOUT');
    await expect(gate.run(async () => 1, 'a')).rejects.toThrow('暂停排队');
    await expect(gate.run(async () => 2, 'b')).resolves.toBe(2);
    clock.mockReturnValue(116000);
    await expect(gate.run(async () => 3, 'a', true)).rejects.toThrow(
      '暂停排队',
    );
    await expect(gate.run(async () => 4, 'a')).resolves.toBe(4);
  } finally {
    clock.mockRestore();
  }
});
test('health and maintenance are denied outside growth', async () => {
  await centerIdentity.run('fjx', async () => {
    await expect(health()).rejects.toMatchObject({ status: 403 });
    await expect(maintenance('preview')).rejects.toMatchObject({ status: 403 });
  });
});
test('desk cache misses never call Doris or persist an empty snapshot', async () => {
  const queryMetric = jest.fn(),
    saveBiCache = jest.fn();
  const bi = new PaidGrowthService(
    { getBiCache: () => undefined, saveBiCache } as never,
    { queryMetric } as never,
    {} as never,
  );
  const result = await bi.day(
    {
      date: '2025-01-01',
      level: 'products',
      levels: 'products,channels,optimizers',
    },
    undefined,
    true,
  );
  expect(result.daily.state).toBe('missing');
  expect(queryMetric).not.toHaveBeenCalled();
  expect(saveBiCache).not.toHaveBeenCalled();
});
test('ROAS repair skips successful dates even if their regular refresh is due', async () => {
  const part = jest.fn(async () => ({
    rows: [],
    state: 'cached',
    updatedAt: new Date().toISOString(),
  }));
  const save = jest.fn();
  const service = new RoasReportService(
    { part } as never,
    {
      select: jest.fn(),
      save,
      readTracked: ({ date }: { date: string }) =>
        date === '2025-01-01'
          ? { entry: { updatedAt: date, data: { rows: [], issues: [] } } }
          : { error: 'timeout', attempt: reportCycle() },
    } as never,
  );
  await service.query({
    start: '2025-01-01',
    end: '2025-01-02',
    platform: 'ios',
    retryFailed: true,
  });
  expect(part).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0].date).toBe('2025-01-02');
});
