import { completeBiQuery } from '@server/modules/growth-decision/paid-growth-query';
import { personalDataIdentity } from '@server/common/utils/personal-doris';
import * as credentials from '@server/common/utils/personal-doris';
import { DorisQueryGate } from '@server/modules/growth-decision/doris-query-gate';
import { GrowthDataFetchService } from '@server/modules/growth-decision/growth-data-fetch.service';
import { PaidGrowthService } from '@server/modules/growth-decision/paid-growth.service';
import { biTrendPoint } from '@shared/bi-summary';
import { biRows } from '@shared/paid-growth';

const request = {
  date: '2026-11-21',
  appId: '3',
  media: 'tiktok',
  level: 'creatives' as const,
  levels: 'creatives',
};
const identity = { app_id: 3, media_source: 'tiktok', campaign_id: 'c' };
function fixture() {
  const cache = new Map<string, string>();
  let mode = 'normal';
  const queryMetric = jest.fn(async (args: Record<string, unknown>) => {
    const filters = JSON.parse(String(args.filters_json));
    const dims = args.dimensions as string[];
    const detail = dims.includes('creative_id');
    if (!filters.metric_id)
      return {
        rows: detail
          ? [
              { ...identity, creative_id: 'a', spend: 30 },
              { ...identity, creative_id: 'b', spend: 70 },
            ]
          : [{ spend: 100 }],
      };
    const grouped = Array.isArray(filters.metric_id);
    const metricIds: string[] = grouped
      ? filters.metric_id
      : [filters.metric_id];
    if (mode === 'timeout') throw new Error('Doris timeout');
    if (mode === 'refused' && grouped)
      throw new Error('Error executing tool query_metric');
    if (mode === 'denied')
      throw new Error("Error executing tool 'query_metric': permission denied");
    if (detail && mode === 'cap' && grouped)
      return { rows: [], truncated: true };
    return {
      rows: metricIds.map((metric_id) => ({
        ...(grouped ? { metric_id } : {}),
        ...(detail ? { ...identity, creative_id: 'b' } : {}),
        metric_value:
          metric_id === 'revenue'
            ? mode === 'backfilled'
              ? 35
              : 25
            : detail && mode === 'bad'
              ? 6
              : 5,
      })),
    };
  });
  const getBiCache = jest.fn((key: string) => cache.get(key));
  const service = new PaidGrowthService(
    {
      getBiCache,
      saveBiCache: (key: string, raw: string) => cache.set(key, raw),
    } as never,
    { queryMetric } as never,
    {} as never,
  );
  return {
    service,
    getBiCache,
    queryMetric,
    cache,
    setMode: (value: string) => {
      mode = value;
    },
  };
}
test('six days of creative BI use four checked reads per day and share raw amounts with the trend', async () => {
  const { service, queryMetric } = fixture();
  for (let i = 21; i <= 26; i++) {
    const day = await service.day({ ...request, date: '2026-11-' + i });
    expect(day.revenue.rows[0]).not.toHaveProperty('metric_id');
    expect(biTrendPoint(day)).toMatchObject({
      row: { spend: 100, revenue: 25, events: 5, d0Roas: 25, eventCost: 20 },
      stale: false,
    });
  }
  expect(queryMetric).toHaveBeenCalledTimes(24);
  expect((await service.day(request)).events.state).toBe('cached');
  expect(queryMetric).toHaveBeenCalledTimes(24);
});
test('detail ROAS uses the backfilled source after refresh and hides a ratio based on stale revenue', async () => {
  const { service, setMode } = fixture();
  const roas = async (refresh?: string) =>
    biRows([await service.day({ ...request, refresh })]).find(
      (row) => row.spend === 70,
    );
  expect((await roas())?.d0Roas).toBeCloseTo((25 / 70) * 100);
  setMode('backfilled');
  expect((await roas())?.revenue).toBe(25);
  expect((await roas('1'))?.d0Roas).toBe(50);
  setMode('timeout');
  expect(await roas('1')).toMatchObject({
    spend: 70,
    revenue: 35,
    d0Roas: null,
  });
  setMode('backfilled');
  expect((await roas('1'))?.d0Roas).toBe(50);
});
test('a forced creative pull reads large cached snapshots only for sources that fail', async () => {
  const { service, getBiCache, setMode } = fixture();
  await service.day(request);
  getBiCache.mockClear();
  await service.day({ ...request, refresh: '1' });
  expect(getBiCache).not.toHaveBeenCalled();
  setMode('timeout');
  const day = await service.day({ ...request, refresh: '1' });
  expect(day.daily.state).toBe('fresh');
  expect(day.revenue.state).toBe('stale');
  expect(getBiCache).toHaveBeenCalledTimes(2);
});
test('a single cache miss reads only the missing metric', async () => {
  const { service, queryMetric, cache } = fixture();
  await service.day(request);
  for (const key of cache.keys())
    if (key.includes('revenue_events')) cache.delete(key);
  queryMetric.mockClear();
  const day = await service.day(request);
  expect(day.revenue.state).toBe('cached');
  expect(day.events.state).toBe('fresh');
  expect(queryMetric).toHaveBeenCalledTimes(2);
  for (const [args] of queryMetric.mock.calls)
    expect(JSON.parse(String(args.filters_json)).metric_id).toBe(
      'revenue_events',
    );
});
test('a rejected combined query switches both D0 metrics to scalar reads for this day', async () => {
  const { service, setMode, queryMetric } = fixture();
  setMode('refused');
  const day = await service.day(request);
  expect(day.revenue.state).toBe('fresh');
  expect(day.events.state).toBe('fresh');
  expect(biTrendPoint(day).row).toMatchObject({
    revenue: 25,
    events: 5,
    spend: 100,
  });
  const grouped = queryMetric.mock.calls.filter(([q]) =>
    Array.isArray(JSON.parse(String(q.filters_json)).metric_id),
  );
  expect(grouped).toHaveLength(1);
  expect(queryMetric).toHaveBeenCalledTimes(7);
});

test('tool permission errors keep the previous verified data without splitting or retrying', async () => {
  const { service, setMode, queryMetric } = fixture();
  const old = await service.day(request);
  queryMetric.mockClear();
  setMode('denied');
  const day = await service.day({ ...request, refresh: '1' });
  expect(queryMetric).toHaveBeenCalledTimes(3);
  expect(day.revenue).toMatchObject({
    state: 'stale',
    rows: old.revenue.rows,
    updatedAt: old.revenue.updatedAt,
  });
  expect(day.events.message).toContain('permission denied');
});

test('rejected wide detail pages use the legacy limit, split capped results and reconcile', async () => {
  const query = jest.fn(async (q: Record<string, unknown>) => {
    if (q.limit === 4000) throw new Error('Error executing tool query_metric');
    const dims = q.dimensions as string[];
    if (!dims.length) return { rows: [{ spend: 1100 }] };
    if (dims.length === 1)
      return {
        rows: ['a', 'b'].map((campaign_id) => ({ campaign_id, spend: 550 })),
      };
    const { campaign_id } = JSON.parse(String(q.filters_json));
    return {
      rows: Array.from({ length: campaign_id ? 550 : 1000 }, (_, i) => ({
        campaign_id,
        creative_id: String(i),
        spend: 1,
      })),
    };
  });
  const rows = await completeBiQuery(query, {
    dataset: 'bi_ads.ads_paid_acquisition_daily',
    dimensions: ['campaign_id', 'creative_id'],
    metrics: ['spend'],
    filters_json: '{}',
  });
  expect(rows).toHaveLength(1100);
  expect(query.mock.calls.filter(([q]) => q.limit === 4000)).toHaveLength(1);
});
test('a capped combined result falls back to verified individual reads', async () => {
  const { service, queryMetric, setMode } = fixture();
  setMode('cap');
  const day = await service.day(request);
  expect(queryMetric).toHaveBeenCalledTimes(6);
  expect(day.events.state).toBe('fresh');
  expect(biTrendPoint(day).row).toMatchObject({ events: 5, revenue: 25 });
});
test('reconciliation is independent, a timeout preserves stale data without fanning out retries', async () => {
  const { service, queryMetric, setMode } = fixture();
  setMode('bad');
  const bad = await service.day(request);
  expect(bad.events.state).toBe('missing');
  expect(biTrendPoint(bad).row).toMatchObject({ events: null, revenue: 25 });
  setMode('normal');
  await service.day(request);
  setMode('timeout');
  queryMetric.mockClear();
  const old = await service.day({ ...request, refresh: '1' });
  expect(queryMetric).toHaveBeenCalledTimes(3);
  expect(old.events.state).toBe('stale');
  expect(biTrendPoint(old)).toMatchObject({
    row: { events: 5, revenue: 25 },
    stale: true,
  });
});
test('three busy scopes rotate before a second turn, preserving FIFO within a scope', async () => {
  const gate = new DorisQueryGate();
  const order: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  const job = (scope: string, label: string) =>
    gate.run(async () => {
      order.push(label);
      await blocked;
    }, scope);
  const all = [
    job('a', 'a1'),
    job('a', 'a2'),
    job('a', 'a3'),
    job('b', 'b1'),
    job('b', 'b2'),
    job('c', 'c1'),
  ];
  release();
  await Promise.all(all);
  expect(order).toEqual(['a1', 'a2', 'b1', 'c1', 'a3', 'b2']);
});
describe('MCP session reuse', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  function setup() {
    const service = new GrowthDataFetchService(
      {} as never,
      {} as never,
      {} as never,
    );
    const auth = jest
      .spyOn(credentials, 'readPersonalDorisToken')
      .mockReturnValue('test-only');
    let opened = 0,
      failure = 0;
    const replies: unknown[] = [];
    const calls: [string, number][] = [];
    const transport = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init!.body));
        const session = new Headers(init!.headers).get('mcp-session-id') || '';
        if (body.method === 'initialize')
          return Response.json(
            { result: {} },
            { headers: { 'mcp-session-id': 's' + ++opened } },
          );
        if (body.method === 'notifications/initialized')
          return new Response(null, { status: 202 });
        calls.push([session, body.id]);
        if (replies.length) return Response.json(replies.shift());
        if (failure) {
          const status = failure;
          failure = 0;
          return new Response(null, { status });
        }
        return Response.json({
          result: { structuredContent: { rows: [{ spend: 1 }] } },
        });
      });
    const read = (username = 'a', revision = '1', dataset = 'daily') =>
      personalDataIdentity.run({ username, revision }, () =>
        service.queryMetric({ dataset }),
      );
    return {
      auth,
      read,
      calls,
      service,
      replies,
      transport,
      fail: (status: number) => {
        failure = status;
      },
    };
  }
  test('reuses initialization only within a credential and a scope, including revision and idle expiry', async () => {
    jest.useFakeTimers();
    const { auth, read, calls, transport } = setup();
    await read();
    await read();
    expect(transport).toHaveBeenCalledTimes(4);
    await read('b');
    await read('a', '2');
    auth.mockReturnValue('rotated-test-only');
    await read();
    await jest.advanceTimersByTimeAsync(300001);
    await read();
    expect(auth).toHaveBeenCalledTimes(6);
    expect(calls).toEqual([
      ['s1', 2],
      ['s1', 3],
      ['s2', 2],
      ['s3', 2],
      ['s4', 2],
      ['s5', 2],
    ]);
  });
  test('reopens expired sessions once, never replays permission failures', async () => {
    const { read, fail, calls } = setup();
    await read();
    fail(404);
    await read();
    fail(403);
    await expect(read()).rejects.toThrow('403');
    expect(calls).toEqual([
      ['s1', 2],
      ['s1', 3],
      ['s2', 2],
      ['s2', 3],
    ]);
  });
  test('a masked tool error gets a single fresh session and a verified same-day aggregate', async () => {
    const { read, calls, service, replies, transport } = setup();
    await read();
    const args = {
      dataset: 'bi_ads.ads_paid_acquisition_daily',
      dimensions: [],
      metrics: ['spend'],
      start_date: request.date,
      end_date: request.date,
      filters_json: '{"app_id":3}',
    };
    const error = {
      result: {
        isError: true,
        content: [{ type: 'text', text: 'Error executing tool query_metric' }],
      },
    };
    replies.push(error, {
      result: {
        structuredContent: { rows: [{ report_date: request.date, spend: 50 }] },
      },
    });
    const query = () =>
      personalDataIdentity.run({ username: 'a', revision: '1' }, () =>
        service.queryMetric(args),
      );
    const [a, b] = await Promise.all([query(), query()]);
    expect(a).toEqual(b);
    expect(a.rows?.[0].spend).toBe(50);
    expect(calls).toEqual([
      ['s1', 2],
      ['s1', 3],
      ['s2', 2],
    ]);
    const last = transport.mock.calls.at(-1)![1]!;
    expect(JSON.parse(String(last.body)).params.arguments).toEqual({
      ...args,
      dimensions: ['report_date'],
      limit: 1000,
    });
    replies.push(error, {
      result: {
        structuredContent: { rows: [{ report_date: '2026-11-20', spend: 50 }] },
      },
    });
    await expect(query()).rejects.toThrow('汇总日期');
  });

  test('persistent RPC errors stop after one recovery attempt, and return the stage', async () => {
    const { calls, read, replies } = setup();
    const failure = {
      error: { message: "Error executing tool 'query_metric'" },
    };
    replies.push(failure, failure);
    await expect(read()).rejects.toThrow('新会话中仍失败');
    expect(calls).toEqual([
      ['s1', 2],
      ['s2', 2],
    ]);
  });

  test.each(['permission denied', 'query timeout', 'rate limit reached'])(
    'tool error with %s is never replayed',
    async (reason) => {
      const { read, replies, calls } = setup();
      replies.push({
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Error executing tool query_metric: ' + reason,
            },
          ],
        },
      });
      await expect(read()).rejects.toThrow(reason);
      expect(calls).toHaveLength(1);
    },
  );
  test('simultaneous queries never use the same session', async () => {
    const { read, calls } = setup();
    await read();
    await Promise.all([read(), read('a', '1', 'cohort')]);
    expect(calls.map((c) => c[0])).toEqual(['s1', 's1', 's2']);
  });
});

test('a gateway rejecting campaign lists reads disjoint single IDs and verifies every manifest total', async () => {
  const groups = Array.from({ length: 9 }, (_, i) => ({
    campaign_id: String(i),
    spend: 1,
  }));
  const query = jest.fn(async (q: Record<string, unknown>) => {
    const dimensions = q.dimensions as string[];
    if (!dimensions.length) return { rows: [{ spend: 9 }] };
    if (dimensions.length === 1)
      return dimensions[0] === 'campaign_id'
        ? { rows: groups }
        : { rows: [], truncated: true };
    const id = JSON.parse(String(q.filters_json)).campaign_id;
    if (!id) return { rows: [], truncated: true };
    if (Array.isArray(id)) throw new Error('Error executing tool query_metric');
    return { rows: [{ campaign_id: id, creative_id: 'a', spend: 1 }] };
  });
  const rows = await completeBiQuery(query, {
    dataset: 'bi_ads.ads_paid_acquisition_daily',
    dimensions: ['campaign_id', 'creative_id'],
    metrics: ['spend'],
    filters_json: '{}',
  });
  expect(rows.map((row) => row.campaign_id)).toEqual(
    groups.map((group) => group.campaign_id),
  );
});
test('large paid slices batch campaign IDs but reject even offsetting campaign errors', async () => {
  const groups = Array.from({ length: 96 }, (_, i) => ({
    campaign_id: String(i),
    spend: 50,
  }));
  const args = {
    dataset: 'bi_ads.ads_paid_acquisition_daily',
    dimensions: ['campaign_id', 'creative_id'],
    metrics: ['spend'],
    filters_json: '{"app_id":3}',
  };
  let corrupt = false;
  const query = jest.fn(async (q: Record<string, unknown>) => {
    const dims = q.dimensions as string[];
    const filters = JSON.parse(String(q.filters_json));
    expect(filters.app_id).toBe(3);
    if (!dims.length) return { rows: [{ spend: 4800 }] };
    if (dims.length === 1)
      return dims[0] === 'campaign_id'
        ? { rows: groups }
        : { rows: [], truncated: true };
    if (!filters.campaign_id) return { rows: [], truncated: true };
    const ids = filters.campaign_id as string[];
    expect(ids.length).toBeLessThanOrEqual(24);
    return {
      rows: ids.flatMap((campaign_id) =>
        Array.from({ length: 50 }, (_, creative_id) => ({
          campaign_id,
          creative_id,
          spend:
            corrupt && campaign_id === '0'
              ? 2
              : corrupt && campaign_id === '1'
                ? 0
                : 1,
        })),
      ),
    };
  });
  expect(await completeBiQuery(query, args)).toHaveLength(4800);
  expect(query).toHaveBeenCalledTimes(8);
  corrupt = true;
  await expect(completeBiQuery(query, args)).rejects.toThrow(
    '明细与汇总不一致',
  );
});
