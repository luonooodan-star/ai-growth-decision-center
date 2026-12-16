import { reportCutoff } from '@server/modules/growth-decision/report-freshness';
import { biRows } from '@shared/paid-growth';
import type { BiDay } from '@shared/paid-growth.interface';
import { completeBiQuery } from '@server/modules/growth-decision/paid-growth-query';
import {
  PaidGrowthService,
  biQueryLevels,
  validateBiQuery,
} from '@server/modules/growth-decision/paid-growth.service';
import { LocalDatabaseService } from '@server/database/local-database.service';
import { AdAdjustmentService } from '@server/modules/growth-decision/ad-adjustment.service';
import { GrowthDecisionService } from '@server/modules/growth-decision/growth-decision.service';
import { GrowthDataFetchService } from '@server/modules/growth-decision/growth-data-fetch.service';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { centerIdentity } from '@server/common/utils/center-identity';
import * as centerRoles from '@server/common/utils/center-role';

const dimension = {
  app_id: 11,
  app_name: 'WingsLite(Android)',
  media_source: 'facebook',
};
const day = (date = '2026-09-19'): BiDay => ({
  date,
  level: 'overall',
  daily: {
    state: 'fresh',
    rows: [
      {
        ...dimension,
        spend: 10,
        impressions: 1000,
        media_clicks: 10,
        adjust_installs: 50,
        media_installs: 100,
      },
    ],
  },
  revenue: { state: 'fresh', rows: [{ ...dimension, metric_value: 5 }] },
  events: { state: 'fresh', rows: [{ ...dimension, metric_value: 20 }] },
});
describe('integrated paid growth BI', () => {
  test('reads a 2295-row ROAS slice in one detail query and still verifies totals', async () => {
    const args = {
      dataset: 'bi_ads.ads_paid_acquisition_cohort_metric',
      dimensions: ['campaign_id', 'cohort_index'],
      metrics: ['cumulative_metric_value'],
    };
    const rows = Array.from({ length: 2295 }, (_, i) => ({
      campaign_id: String(Math.floor(i / 15)),
      cohort_index: i % 15,
      cumulative_metric_value: 1,
    }));
    const query = jest.fn(async (q: Record<string, unknown>) =>
      (q.dimensions as string[]).length
        ? { rows: rows.slice(0, Number(q.limit)) }
        : { rows: [{ cumulative_metric_value: rows.length }] },
    );
    expect(await completeBiQuery(query, args)).toHaveLength(rows.length);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0].limit).toBe(4000);
  });

  test('treats a legacy 1000-row cap as incomplete even with a larger requested page', async () => {
    const query = async (q: Record<string, unknown>) => ({
      rows: (q.dimensions as string[]).length
        ? Array.from({ length: 1000 }, () => ({ creative_id: '1', spend: 1 }))
        : [{ spend: 1000 }],
    });
    await expect(
      completeBiQuery(query, {
        dataset: 'bi_ads.ads_paid_acquisition_daily',
        dimensions: ['creative_id'],
        metrics: ['spend'],
      }),
    ).rejects.toThrow('无法安全分片');
  });

  test('500 campaigns across countries use low-cardinality shards, not 500 campaign requests', async () => {
    const rows = ['IN', 'US', 'BR'].flatMap((country_code) =>
      Array.from({ length: 500 }, (_, i) => ({
        campaign_id: String(i + 1),
        campaign_name: `Campaign ${i}`,
        buyer_alias: 'alice',
        country_code,
        spend: 1,
      })),
    );
    const query = jest.fn(async (q: Record<string, unknown>) => {
      const dims = q.dimensions as string[];
      const filters = JSON.parse(String(q.filters_json || '{}'));
      if (!dims.length) return { rows: [{ spend: 1500 }] };
      if (dims.length === 1 && dims[0] === 'buyer_alias')
        return { rows: [{ buyer_alias: 'alice', spend: 1500 }] };
      if (dims.length === 1 && dims[0] === 'country_code')
        return {
          rows: ['IN', 'US', 'BR'].map((country_code) => ({
            country_code,
            spend: 500,
          })),
        };
      if (dims.length === 1)
        throw Error('Should not enumerate hundreds of campaigns');
      const selected = filters.country_code
        ? rows.filter((r) => r.country_code === filters.country_code)
        : rows;
      return {
        rows: selected.slice(0, 1000),
        truncated: selected.length > 1000,
      };
    });
    expect(
      await completeBiQuery(query, {
        dimensions: [
          'campaign_id',
          'campaign_name',
          'buyer_alias',
          'country_code',
        ],
        metrics: ['spend'],
        filters_json: '{}',
      }),
    ).toHaveLength(1500);
    expect(query).toHaveBeenCalledTimes(7);
  });
  test('weighted metrics distinguish media CPI, Adjust CPI, and full-spend D0', () => {
    const a = day(),
      b = day('2026-09-18');
    b.daily.rows[0].spend = 30;
    const row = biRows([a, b])[0];
    expect(row.spend).toBe(40);
    expect(row.cpi).toBe(0.4);
    expect(row.mediaCpi).toBe(0.2);
    expect(row.d0Roas).toBe(25);
  });
  test('missing cohort and missing report days do not become zero', () => {
    const a = day();
    a.revenue.rows = [];
    expect(biRows([a])[0].d0Roas).toBeNull();
    const b = day('2026-09-18');
    b.daily = { state: 'missing', rows: [] };
    expect(biRows([day(), b])[0].spend).toBeNull();
  });
  test('renamed campaigns merge by ID while names without IDs remain separate', () => {
    const a = day();
    a.level = 'campaigns';
    a.daily.rows = [
      { ...a.daily.rows[0], campaign_id: 'x', campaign_name: 'old' },
      { ...a.daily.rows[0], campaign_id: 'x', campaign_name: 'new' },
    ];
    a.revenue.rows = [
      {
        ...dimension,
        campaign_id: 'x',
        campaign_name: 'new',
        metric_value: 10,
      },
    ];
    a.events.rows = [];
    expect(biRows([a])).toHaveLength(1);
    expect(biRows([a])[0].spend).toBe(20);
    a.daily.rows.forEach((r) => {
      delete r.campaign_id;
    });
    expect(biRows([a])).toHaveLength(3);
  });
  test('app and channel identities are isolated', () => {
    const a = day();
    a.daily.rows.push({ ...a.daily.rows[0], app_id: 12 });
    a.daily.rows.push({
      ...a.daily.rows[0],
      media_source: 'facebook_web',
      spend: 7,
    });
    expect(biRows([a])).toHaveLength(3);
    expect(biRows([a]).find((r) => r.media === 'facebook')?.spend).toBe(10);
    expect(biRows([a]).find((r) => r.media === 'facebook_web')?.spend).toBe(7);
  });
  test('product totals combine channels while channel rows keep them separate', () => {
    const report = day();
    report.level = 'products';
    report.daily.rows.push({
      ...report.daily.rows[0],
      media_source: 'facebook_web',
      spend: 7,
    });
    report.revenue.rows.push({
      ...report.revenue.rows[0],
      media_source: 'facebook_web',
      metric_value: 3,
    });
    expect(biRows([report])).toMatchObject([
      { media: '全部渠道', spend: 17, revenue: 8 },
    ]);
    report.level = 'channels';
    expect(biRows([report]).map((row) => [row.media, row.spend])).toEqual([
      ['facebook', 10],
      ['facebook_web', 7],
    ]);
  });
  test('selected dimensions form one combined grouping, not separate reports', () => {
    const report = day();
    report.level = 'products';
    report.levels = ['products', 'channels'];
    report.daily.rows.push({
      ...report.daily.rows[0],
      media_source: 'facebook_web',
      spend: 7,
    });
    report.revenue.rows.push({
      ...report.revenue.rows[0],
      media_source: 'facebook_web',
      metric_value: 3,
    });
    const rows = biRows([report]);
    expect(rows.map((row) => [row.label, row.spend, row.revenue])).toEqual([
      ['WingsLite(Android) / facebook', 10, 5],
      ['WingsLite(Android) / facebook_web', 7, 3],
    ]);
  });
  test('all-product channel view groups the same channel across products', () => {
    const report = day();
    report.level = 'channels';
    report.daily.rows.push({
      ...report.daily.rows[0],
      app_id: 12,
      app_name: 'Another App',
      spend: 7,
    });
    report.revenue.rows.push({
      ...report.revenue.rows[0],
      app_id: 12,
      app_name: 'Another App',
      metric_value: 3,
    });
    expect(biRows([report])).toMatchObject([
      {
        appId: 0,
        appName: '全部产品',
        media: 'facebook',
        spend: 17,
        revenue: 8,
      },
    ]);
    report.scopeAppId = 11;
    report.daily.rows.pop();
    report.revenue.rows.pop();
    expect(biRows([report])[0]).toMatchObject({ appId: 11, spend: 10 });
  });
  test('rejects malformed dates and unsupported dimensions', () => {
    expect(
      biQueryLevels({
        date: '2026-09-19',
        level: 'products',
        levels: 'products,channels,countries',
      }),
    ).toEqual(['products', 'channels', 'countries']);
    expect(() =>
      validateBiQuery({
        date: '2026-09-19',
        level: 'products',
        levels: 'products,invalid',
      }),
    ).toThrow('查看维度无效');
    expect(() =>
      validateBiQuery({
        date: '2026-09-19',
        level: 'products',
        levels: 'products,products',
      }),
    ).toThrow('查看维度无效');
    expect(() =>
      validateBiQuery({ date: '2026-99-01', level: 'overall' }),
    ).toThrow('日期无效');
    expect(() =>
      validateBiQuery({ date: '2026-02-30', level: 'overall' }),
    ).toThrow('日期无效');
    expect(() =>
      validateBiQuery({
        date: '2026-09-19',
        level: 'overall',
        appId: '0 OR 1',
      }),
    ).toThrow();
  });
  test('splits a capped result and reconciles additive totals', async () => {
    const query = jest.fn(async (q: Record<string, unknown>) => {
      const dims = q.dimensions as string[];
      const filter = JSON.parse(String(q.filters_json || '{}'));
      if (!dims.length) return { rows: [{ spend: 1001 }] };
      if (filter.country_code)
        return {
          rows: Array.from(
            { length: filter.country_code === 'IN' ? 500 : 501 },
            (_, i) => ({
              country_code: filter.country_code,
              campaign_id: i,
              spend: 1,
            }),
          ),
        };
      if (dims.length === 1)
        return {
          rows: [
            { country_code: 'IN', spend: 500 },
            { country_code: 'PK', spend: 501 },
          ],
        };
      return { rows: Array.from({ length: 1000 }, () => ({ spend: 1 })) };
    });
    expect(
      await completeBiQuery(query, {
        dimensions: ['country_code', 'campaign_id'],
        metrics: ['spend'],
      }),
    ).toHaveLength(1001);
  });
  test('under-limit inconsistencies fail instead of publishing incomplete rows', async () => {
    await expect(
      completeBiQuery(
        async (q) => ({
          rows: (q.dimensions as string[]).length
            ? [{ spend: 1 }]
            : [{ spend: 10 }],
        }),
        { dimensions: ['app_id'], metrics: ['spend'] },
      ),
    ).rejects.toThrow('明细与汇总不一致');
  });
});

describe('BI persistence and product registration', () => {
  let db: LocalDatabaseService, directory: string, oldPath: string | undefined;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'growth-bi-test-'));
    oldPath = process.env.GROWTH_DATABASE_PATH;
    process.env.GROWTH_DATABASE_PATH = join(directory, 'test.sqlite');
    db = new LocalDatabaseService();
  });
  afterEach(() => {
    db.onModuleDestroy();
    if (oldPath === undefined) delete process.env.GROWTH_DATABASE_PATH;
    else process.env.GROWTH_DATABASE_PATH = oldPath;
    rmSync(directory, { recursive: true, force: true });
  });
  const service = (queryMetric: jest.Mock) =>
    new PaidGrowthService(
      db,
      { queryMetric } as unknown as GrowthDataFetchService,
      new GrowthDecisionService(db),
    );
  test('campaign history uses a single scoped week per source, reuses cached results and preserves missing days and zero D0', async () => {
    const q = {
      appId: '3',
      campaignId: '7708966031700033557',
      media: 'tiktok',
      endDate: '2026-12-10',
    };
    const query = jest.fn(async (args: Record<string, unknown>) => {
      const cohort =
        args.dataset === 'bi_ads.ads_paid_acquisition_cohort_metric';
      const dims = args.dimensions as string[];
      expect(args).toMatchObject({
        start_date: '2026-12-04',
        end_date: q.endDate,
      });
      expect(JSON.parse(String(args.filters_json))).toEqual({
        app_id: 3,
        campaign_id: q.campaignId,
        media_source: q.media,
        ...(cohort
          ? { cohort_unit: 'D', cohort_index: 0, metric_id: 'revenue' }
          : {}),
      });
      const values = cohort
        ? { metric_value: 0 }
        : {
            spend: 48.39,
            adjust_installs: 23,
            impressions: 1000,
            media_clicks: 10,
            media_installs: 25,
          };
      if (!dims.length) return { rows: [values] };
      return {
        rows: [
          {
            ...values,
            app_id: 3,
            app_name: 'Mellow',
            campaign_id: q.campaignId,
            campaign_name: 'Test',
            media_source: q.media,
            [cohort ? 'install_date' : 'report_date']: '2026-12-04',
          },
        ],
      };
    });
    const bi = service(query);
    const result = await bi.campaignHistory(q);
    expect(query).toHaveBeenCalledTimes(4);
    expect(result).toHaveLength(7);
    expect(biRows([result[0]])[0]).toMatchObject({
      campaignId: q.campaignId,
      spend: 48.39,
      installs: 23,
      d0Roas: 0,
    });
    expect(biRows([result[6]])).toEqual([]);
    expect((await bi.campaignHistory(q))[0].revenue.state).toBe('cached');
    expect(query).toHaveBeenCalledTimes(4);
    await expect(
      bi.campaignHistory({ ...q, campaignId: '' }),
    ).rejects.toThrow();
  });
  test('rolling history reuses six verified days and reads just the new date after restart', async () => {
    const query = jest.fn(async (_args: Record<string, unknown>) => ({
      rows: [],
    }));
    const q = {
      appId: '3',
      media: 'tiktok',
      campaignId: '1234',
      endDate: '2026-09-10',
    };
    const bi = service(query);
    await bi.campaignHistory(q);
    query.mockClear();
    const next = { ...q, endDate: '2026-09-11' };
    const preview = await service(query).campaignHistory({
      ...next,
      cacheOnly: '1',
    });
    expect(preview.map((d) => d.daily.state)).toEqual([
      ...Array(6).fill('cached'),
      'missing',
    ]);
    expect(query).not.toHaveBeenCalled();
    await service(query).campaignHistory(next);
    expect(query).toHaveBeenCalledTimes(4);
    for (const [args] of query.mock.calls)
      expect(args).toMatchObject({
        start_date: next.endDate,
        end_date: next.endDate,
      });
    query.mockClear();
    await bi.campaignHistory({ ...next, refresh: '1' });
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[0][0]).toMatchObject({
      start_date: '2026-09-05',
      end_date: next.endDate,
    });
  });

  test('campaign popup projects only matching records from the saved all-product day', async () => {
    const query = jest.fn(async (args: Record<string, unknown>) => {
      const filters = JSON.parse(String(args.filters_json));
      const detail = (args.dimensions as string[]).includes('campaign_id');
      const ids = Array.isArray(filters.metric_id)
        ? filters.metric_id
        : [filters.metric_id];
      return {
        rows: ids.flatMap((metric_id: string) =>
          (detail ? ['42', '43'] : ['']).map((campaign_id) => ({
            ...(detail
              ? { app_id: 3, media_source: 'tiktok', campaign_id }
              : {}),
            ...(metric_id
              ? { metric_id, metric_value: detail ? 5 : 10 }
              : { spend: detail ? 10 : 20 }),
          })),
        ),
      };
    });
    const bi = service(query);
    await bi.day({
      date: '2026-09-10',
      level: 'campaigns',
      levels: 'campaigns',
    });
    query.mockClear();
    const history = await bi.campaignHistory({
      appId: '3',
      media: 'tiktok',
      campaignId: '42',
      endDate: '2026-09-10',
      cacheOnly: '1',
    });
    expect(query).not.toHaveBeenCalled();
    expect(history[6].daily.rows).toHaveLength(1);
    expect(biRows([history[6]])[0]).toMatchObject({
      campaignId: '42',
      spend: 10,
      revenue: 5,
      d0Roas: 50,
    });
    expect(history[0].daily.state).toBe('missing');
  });

  test('Shanghai D0 cutoff stops advancing after a successful D+2 calibration, but D14 keeps advancing', () => {
    const cutoff = (at: string, cohort = 0) =>
      reportCutoff('2026-12-10', cohort, Date.parse(at));
    expect(cutoff('2026-12-11T04:00Z')).toBe(
      Date.parse('2026-12-11T03:00Z') + 1,
    );
    expect(cutoff('2026-12-12T01:59Z')).toBe(Date.parse('2026-12-11T02:00Z'));
    expect(cutoff('2026-12-12T02:00Z')).toBe(Date.parse('2026-12-12T02:00Z'));
    expect(cutoff('2027-01-12T02:00Z')).toBe(Date.parse('2026-12-12T02:00Z'));
    expect(cutoff('2027-01-12T02:00Z', 14)).toBe(
      Date.parse('2026-12-26T02:00Z'),
    );
  });
  test('campaign history classifies W2A per day and rejects out-of-scope rows', async () => {
    const q = {
      appId: '11',
      campaignId: '41',
      media: 'facebook_web',
      endDate: '2026-12-10',
    };
    const bi = service(jest.fn());
    const source = jest.spyOn(bi, 'part').mockImplementation(async (args) => {
      const daily = args.dataset === 'bi_ads.ads_paid_acquisition_daily';
      return {
        state: 'fresh',
        rows: ['2026-12-09', '2026-12-10'].map((date, i) => ({
          ...dimension,
          campaign_id: q.campaignId,
          campaign_name: daily && i === 0 ? 'W2A old' : 'install',
          [daily ? 'report_date' : 'install_date']: date,
          ...(daily ? { spend: 10 } : { metric_value: 2 }),
        })),
      };
    });
    const history = await bi.campaignHistory(q);
    expect(history[5].revenue.rows[0].media_source).toBe('facebook_web');
    expect(history[6].revenue.rows).toEqual([]);
    source.mockRestore();
    const query = jest.fn(async (args: Record<string, unknown>) => ({
      rows: (args.dimensions as string[]).length
        ? [{ ...dimension, campaign_id: 'other', report_date: q.endDate }]
        : [],
    }));
    const scoped = service(query);
    expect((await scoped.campaignHistory(q))[6].daily).toMatchObject({
      state: 'missing',
      rows: [],
      message: expect.stringContaining('查询范围不一致'),
    });
    query.mockResolvedValue({ rows: [] });
    expect((await scoped.campaignHistory(q))[6].daily.state).toBe('fresh');
  });
  test('designer campaign history reads only delivery, even with operator revenue cached', async () => {
    const query = jest.fn(async () => ({ rows: [] }));
    const bi = service(query);
    const q = {
      appId: '3',
      media: 'tiktok',
      campaignId: '42',
      endDate: '2026-12-10',
    };
    await bi.campaignHistory(q);
    query.mockClear();
    const role = jest
      .spyOn(centerRoles, 'readCenterRole')
      .mockResolvedValue('designer');
    try {
      const history = await centerIdentity.run('zxy', () =>
        bi.campaignHistory(q),
      );
      expect(
        history.every(
          (day) =>
            day.revenue.state === 'unsupported' &&
            day.revenue.rows.length === 0,
        ),
      ).toBe(true);
      expect(query).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({
          dataset: 'bi_ads.ads_paid_acquisition_daily',
        }),
        4000,
      );
    } finally {
      role.mockRestore();
    }
  });
  test.each(['zxy', 'cz'])(
    'designer %s never queries cohort or returns cached revenue',
    async (username) => {
      const role = jest
        .spyOn(centerRoles, 'readCenterRole')
        .mockResolvedValue('designer');
      try {
        const query = jest.fn(async () => ({ rows: [] }));
        const s = service(query);
        const q = { date: '2026-10-12', level: 'creatives' as const };
        // Seed a revenue cache through the legacy operator path first.
        await s.day(q);
        query.mockClear();
        const result = await centerIdentity.run(username, () =>
          s.day({ ...q, refresh: '1' }),
        );
        expect(result.revenue).toEqual({ state: 'unsupported', rows: [] });
        expect(result.events).toEqual({ state: 'unsupported', rows: [] });
        expect(query).toHaveBeenCalled();
        for (const [args] of query.mock.calls as unknown as [
          Record<string, unknown>,
        ][]) {
          expect(args.dataset).toBe('bi_ads.ads_paid_acquisition_daily');
          expect(args.metrics).not.toContain('adjust_revenue');
          expect(args.metrics).not.toContain('adjust_revenue_events');
        }
      } finally {
        role.mockRestore();
      }
    },
  );
  test('cached successful data survives source failure and reports stale', async () => {
    const query = jest.fn(async () => ({ rows: [] }));
    const s = service(query);
    const q = {
      date: '2026-09-19',
      level: 'overall' as const,
      appId: '11',
      media: 'facebook',
    };
    expect((await s.day(q)).daily.state).toBe('fresh');
    expect((await s.day(q)).daily.state).toBe('cached');
    query.mockRejectedValue(new Error('connection unavailable'));
    expect((await s.day({ ...q, refresh: '1' })).daily.state).toBe('stale');
  });
  test('opening product options does not query Doris', async () => {
    const query = jest.fn();
    const standardRead = jest
      .spyOn(db, 'listMetricStandards')
      .mockImplementation(() => {
        throw new Error('metrics unavailable');
      });
    expect(await service(query).productOptions()).toEqual([]);
    expect(standardRead).not.toHaveBeenCalled();
    standardRead.mockRestore();
    expect(query).not.toHaveBeenCalled();
  });
  test('product options use cached discovery and expose Web without a new Doris query', async () => {
    const query = jest.fn();
    const s = service(query);
    jest.spyOn(s, 'part').mockResolvedValue({
      state: 'cached',
      rows: [{ ...dimension, spend: 40 }],
    });
    expect((await s.productOptions()).map((p) => p.channel)).toEqual([
      'facebook',
      'facebook_web',
    ]);
    expect(query).not.toHaveBeenCalled();
  });
  test('combined levels request all selected grouping dimensions', async () => {
    const query = jest.fn(async () => ({ rows: [] }));
    const result = await service(query).day({
      date: '2026-09-19',
      level: 'products',
      levels: 'products,channels,countries',
    });
    expect(result.levels).toEqual(['products', 'channels', 'countries']);
    expect(
      query.mock.calls.some(
        ([args]) =>
          (args.dimensions as string[]).includes('country_code') &&
          (args.dimensions as string[]).includes('media_source') &&
          (args.dimensions as string[]).includes('app_id'),
      ),
    ).toBe(true);
  });
  test('adjustment channel breakdown reuses the BI daily cache without cohort queries', async () => {
    const query = jest.fn(async () => ({ rows: [] }));
    const s = service(query);
    const date = '2026-09-19';
    await s.day({ date, level: 'channels', appId: '11' });
    query.mockClear();
    const part = await s.channelSpend(date, '11');
    expect(part.state).toBe('cached');
    expect(query).not.toHaveBeenCalled();
    expect(() => s.channelSpend(date, '')).toThrow('请先选择产品');
  });
  test.each([false, true])(
    'adjustment reuses BI spend and D0 campaign slices (buyer and country: %s)',
    async (localFilters) => {
      const query = jest.fn(async (args: Record<string, unknown>) => {
        const dims = args.dimensions as string[];
        const values =
          args.dataset === 'bi_ads.ads_paid_acquisition_daily'
            ? { spend: 8 }
            : { metric_value: 4 };
        return {
          rows: [
            dims.length
              ? {
                  ...dimension,
                  campaign_id: '123',
                  campaign_name: 'example_W2A',
                  ...(dims.includes('buyer_alias')
                    ? { buyer_alias: 'lzx' }
                    : {}),
                  ...(dims.includes('country_code')
                    ? { country_code: 'US' }
                    : {}),
                  ...values,
                }
              : values,
          ],
        };
      });
      const s = service(query);
      const q = {
        date: new Date().toLocaleDateString('en-CA', {
          timeZone: 'Asia/Shanghai',
        }),
        appId: '11',
        media: 'facebook_web',
      };
      await s.day({
        ...q,
        level: 'campaigns',
        levels: localFilters ? 'campaigns,countries,optimizers' : 'campaigns',
      });
      query.mockClear();
      const adjusted = await new AdAdjustmentService(s).day({
        ...q,
        localFilters: localFilters ? '1' : undefined,
      });
      expect(query).not.toHaveBeenCalled();
      expect(adjusted.daily).toMatchObject({
        state: 'cached',
        rows: [{ media_source: 'facebook_web', buyer_alias: 'lzx', spend: 8 }],
      });
      expect(adjusted.revenue).toMatchObject({
        state: 'cached',
        rows: [{ media_source: 'facebook_web', metric_value: 4 }],
      });
      if (localFilters) {
        expect(adjusted.revenue.rows[0]).toMatchObject({
          buyer_alias: 'lzx',
          country_code: 'US',
        });
      } else {
        expect(adjusted.revenue.rows[0]).not.toHaveProperty('buyer_alias');
      }
    },
  );
  test('W2A campaign names split Facebook spend and D0 even when Doris labels both Facebook', async () => {
    const s = service(jest.fn());
    const read = jest.spyOn(s, 'part').mockImplementation(async (args) => {
      const revenue =
        args.dataset === 'bi_ads.ads_paid_acquisition_cohort_metric';
      return {
        state: 'fresh',
        rows: [
          {
            ...dimension,
            campaign_id: '1',
            campaign_name: 'regular_install',
            ...(revenue ? { metric_value: 5 } : { spend: 10 }),
          },
          {
            ...dimension,
            campaign_id: '2',
            campaign_name: revenue ? 'previous_name' : 'launch_W2A_purchase',
            ...(revenue ? { metric_value: 8 } : { spend: 20 }),
          },
        ],
      };
    });
    const date = '2026-09-19';
    const web = await s.day({
      date,
      level: 'channels',
      appId: '11',
      media: 'facebook_web',
    });
    expect(web.daily.rows.map((row) => row.campaign_id)).toEqual(['2']);
    expect(web.revenue.rows.map((row) => row.campaign_id)).toEqual(['2']);
    expect(biRows([web])[0]).toMatchObject({
      media: 'facebook_web',
      spend: 20,
      revenue: 8,
    });
    const facebook = await s.day({
      date,
      level: 'channels',
      appId: '11',
      media: 'facebook',
    });
    expect(biRows([facebook])[0]).toMatchObject({
      media: 'facebook',
      spend: 10,
      revenue: 5,
    });
    expect(
      read.mock.calls.every(
        ([args]) =>
          (args.dimensions as string[]).includes('campaign_name') &&
          !Object.hasOwn(JSON.parse(String(args.filters_json)), 'media_source'),
      ),
    ).toBe(true);
  });
  test('product discovery exposes a Web option without inventing W2A spend', async () => {
    const s = service(jest.fn());
    jest.spyOn(s, 'part').mockResolvedValue({
      state: 'fresh',
      rows: [{ ...dimension, spend: 40 }],
    });
    const products = await s.products();
    expect(products.map((p) => [p.channel, p.spend])).toEqual([
      ['facebook', 40],
      ['facebook_web', 0],
    ]);
  });
  test('live BI never filters out unfinished D0 and expires cache after five minutes', async () => {
    const query = jest.fn(async (args: Record<string, unknown>) => {
      expect(JSON.parse(String(args.filters_json))).not.toHaveProperty(
        'observation_complete',
      );
      return { rows: [] };
    });
    const s = service(query);
    const q = {
      date: new Date().toLocaleDateString('en-CA', {
        timeZone: 'Asia/Shanghai',
      }),
      level: 'overall' as const,
      appId: '11',
      media: 'facebook',
    };
    await s.day({ date: q.date, level: 'channels' });
    expect(
      query.mock.calls.every(
        ([args]) =>
          !Object.hasOwn(JSON.parse(String(args.filters_json)), 'app_id'),
      ),
    ).toBe(true);
    query.mockClear();
    await s.day({ date: q.date, level: 'channels', appId: '11' });
    expect(
      query.mock.calls.every(
        ([args]) =>
          !Object.hasOwn(JSON.parse(String(args.filters_json)), 'media_source'),
      ),
    ).toBe(true);
    query.mockClear();
    await s.day(q);
    const calls = query.mock.calls.length;
    await s.day(q);
    expect(query.mock.calls.length).toBe(calls);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 301000);
    try {
      expect((await s.day(q)).daily.state).toBe('fresh');
      expect(query.mock.calls.length).toBeGreaterThan(calls);
    } finally {
      clock.mockRestore();
    }
  });
  test('cache retains more than 1500 entries for 90 days and prunes only expired BI data', () => {
    const products = db.listProducts();
    for (let i = 0; i < 1502; i++)
      db.saveBiCache(
        `bounded-${i}`,
        JSON.stringify({
          rows: [],
          updatedAt: new Date(
            Date.now() - 89 * 86400000 + i * 1000,
          ).toISOString(),
        }),
      );
    db.saveBiCache(
      'expired',
      JSON.stringify({
        rows: [],
        updatedAt: new Date(Date.now() - 91 * 86400000).toISOString(),
      }),
    );
    expect(db.getBiCache('expired')).toBeUndefined();
    expect(db.getBiCache('bounded-0')).toBeDefined();
    expect(db.getBiCache('bounded-1501')).toBeDefined();
    expect(db.listProducts()).toEqual(products);
  });
  test('adgroup queries never request unsupported cohort dimensions', async () => {
    const query = jest.fn(async () => ({ rows: [] }));
    const report = await service(query).day({
      date: '2026-09-19',
      level: 'adgroups',
      appId: '11',
      media: 'facebook',
    });
    expect(report.revenue.state).toBe('unsupported');
    expect(
      query.mock.calls.every(
        (call) =>
          !(call as unknown as [Record<string, unknown>])[0].dataset
            ?.toString()
            .includes('cohort'),
      ),
    ).toBe(true);
  });
  test('discovery merges channel spelling variants without merging distinct platforms', async () => {
    const query = jest.fn(async (q: Record<string, unknown>) => ({
      rows: (q.dimensions as string[]).length
        ? ['TikTok', 'tiktok', 'facebook'].map((media_source) => ({
            app_id: 12,
            app_name: 'Mellow(Android)',
            media_source,
            spend: 10,
          }))
        : [{ spend: 30 }],
    }));
    const result = await service(query).syncProducts();
    const active = result.filter((r) => r.spend > 0);
    expect(active).toHaveLength(2);
    expect(
      active.find((r) => r.channel.toLowerCase() === 'tiktok')?.spend,
    ).toBe(20);
    expect(new Set(active.map((r) => r.productId)).size).toBe(2);
  });
  test('registration is idempotent and never copies another product standards', async () => {
    const query = jest.fn(async (q: Record<string, unknown>) => ({
      rows: (q.dimensions as string[]).length
        ? [
            {
              app_id: 12,
              app_name: 'Mellow(Android)',
              media_source: 'facebook',
              spend: 10,
            },
          ]
        : [{ spend: 10 }],
    }));
    const s = service(query);
    const a = await s.syncProducts(),
      b = await s.syncProducts();
    expect(a[0].productId).toBe(b[0].productId);
    const product = db.getProduct(a[0].productId!)!;
    expect(product.dorisAppId).toBe(12);
    expect(product.metrics.some((m) => m.key === product.targetMetric)).toBe(
      true,
    );
    expect(product.campaignRules?.length || 0).toBe(0);
    expect(
      product.metrics.every(
        (m) => m.lowerBound === undefined && m.upperBound === undefined,
      ),
    ).toBe(true);
  });
});
