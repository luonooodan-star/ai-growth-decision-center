import type { DorisQueryResult, DorisRow } from './doris-result-normalizer';
import {
  queryRejection,
  retryWithNewSession,
  toolFailure,
} from './doris-query-failure';

type Query = Record<string, unknown>;
export const optimizerReportDimensions = [
  'app_id',
  'app_name',
  'media_source',
  'buyer_alias',
];
// Wider detail pages avoid a tree of extra queries for high-cardinality ad data.
// Older gateways can still silently cap results at 1,000 rows.
const saturated = (r: DorisQueryResult, limit = 1000) =>
  r.truncated ||
  r.rows?.length === 1000 ||
  (r.rows?.length || 0) >= limit ||
  Number(r.row_count || 0) > (r.rows?.length || 0);
type Source = (args: Query) => Promise<DorisQueryResult>;

/** Scoped to one BI day. Pair only simultaneous cache misses with identical
 * dimensions and filters. Each metric keeps its own totals check and cache key. */
export function pairedD0Source(query: Source): Source {
  const metrics = ['revenue', 'revenue_events'];
  const waiting = new Map<
    string,
    { metric: string; result: Promise<DorisQueryResult | undefined> }
  >();
  let supported = true;
  return async (args) => {
    if (!supported) return query(args);
    const filters = JSON.parse(String(args.filters_json)) as Query;
    const metric = String(filters.metric_id);
    if (!metrics.includes(metric)) return query(args);
    const combined = {
      ...args,
      dimensions: [...(args.dimensions as string[]), 'metric_id'],
      filters_json: JSON.stringify({ ...filters, metric_id: metrics }),
    };
    const key = JSON.stringify(combined);
    let entry = waiting.get(key);
    if (entry?.metric === metric) return query(args);
    if (entry) {
      waiting.delete(key);
    } else {
      const result = Promise.resolve().then(async () => {
        // Only one part missed the cache, so read just that metric.
        if (waiting.delete(key)) return undefined;
        const response = await query(combined).catch((error: unknown) => {
          if (!queryRejection(error)) throw error;
          // Both callers resume their own scalar request, with separate checks.
          supported = false;
          return undefined;
        });
        if (!response) return undefined;
        if (saturated(response, Number(args.limit))) return undefined;
        if (
          response.rows?.some((row) => !metrics.includes(String(row.metric_id)))
        ) {
          supported = false;
          return undefined;
        }
        return response;
      });
      entry = { metric, result };
      waiting.set(key, entry);
    }
    const response = await entry.result;
    // Never treat a capped combined page as complete. Let each metric use
    // its original source and normal bounded splitting, with no retry on timeout.
    if (!response) return query(args);
    const rows = (response.rows || [])
      .filter((row) => row.metric_id === metric)
      .map(({ metric_id: _id, ...row }) => row);
    return { rows, row_count: rows.length };
  };
}

/** Split by disjoint dimension manifests, never use an invented offset or publish a capped result. */
export async function completeBiQuery(
  query: (args: Query) => Promise<DorisQueryResult>,
  args: Query,
): Promise<DorisRow[]> {
  let calls = 0;
  let active = 0;
  const waiting: Array<() => void> = [];
  const deadline = Date.now() + 120000;
  let detailLimit =
    (args.dataset === 'bi_ads.ads_paid_acquisition_daily' ||
      args.dataset === 'bi_ads.ads_paid_acquisition_cohort_metric') &&
    (args.dimensions as string[]).some((field) =>
      ['campaign_id', 'adgroup_id', 'creative_id', 'cohort_index'].includes(
        field,
      ),
    )
      ? 4000
      : 1000;
  const run = async (q: Query, limit = 1000) => {
    if (Date.now() > deadline)
      throw new Error('本次查询超过两分钟，请缩小产品 / 渠道范围后重试');
    if (++calls > 300)
      throw new Error('查询分片超过本次安全上限；请缩小产品 / 渠道范围');
    await new Promise<void>((resolve) => {
      if (active < 2) {
        active++;
        resolve();
      } else waiting.push(resolve);
    });
    try {
      if (Date.now() > deadline)
        throw new Error('本次查询超过两分钟，请缩小产品 / 渠道范围后重试');
      return await query({ ...q, limit });
    } catch (error) {
      if (!(error instanceof Error) || !toolFailure.test(error.message))
        throw error;
      const dimensions = q.dimensions as string[];
      const stage = dimensions.length
        ? `按 ${dimensions.join(' / ')} 分组`
        : '核对汇总';
      throw new Error(`Doris ${stage}时失败 · ${error.message}`);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  const read = async (
    q: Query,
    verifiedByCaller = false,
  ): Promise<DorisRow[]> => {
    let requestedLimit = detailLimit;
    let result: DorisQueryResult;
    try {
      result = await run(q, requestedLimit);
    } catch (error) {
      if (requestedLimit !== 4000 || !queryRejection(error)) throw error;
      // Older gateways can reject the larger limit instead of capping it.
      detailLimit = 1000;
      requestedLimit = detailLimit;
      result = await run(q, requestedLimit);
    }
    if (!saturated(result, requestedLimit)) return result.rows || [];
    const filters = JSON.parse(String(q.filters_json || '{}')) as Record<
      string,
      unknown
    >;
    // The caller already knows the disjoint user ID manifest. An IN filter
    // must be subdivided too; skipping every filtered dimension made large
    // user-event queries impossible to complete when other fields contained NULL.
    const dimensions = q.dimensions as string[];
    const arrayField = dimensions.find(
      (field) =>
        Array.isArray(filters[field]) &&
        (filters[field] as unknown[]).every(
          (v) => v !== null && v !== undefined,
        ) &&
        new Set(filters[field] as unknown[]).size > 1,
    );
    if (arrayField) {
      const values = [...new Set(filters[arrayField] as unknown[])];
      // The root and manifest children already have a control total. Only
      // nested IN splits need another read for their own reconciliation.
      const total = verifiedByCaller
        ? undefined
        : await run({ ...q, dimensions: [] });
      if (total && (saturated(total) || (total.rows?.length || 0) > 1))
        throw new Error('无法确认分片汇总口径');
      const midpoint = Math.ceil(values.length / 2);
      const pieces = await Promise.allSettled(
        [values.slice(0, midpoint), values.slice(midpoint)].map((values) =>
          read({
            ...q,
            filters_json: JSON.stringify({ ...filters, [arrayField]: values }),
          }),
        ),
      );
      const failure = pieces.find((p) => p.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      const rows = pieces.flatMap((p) =>
        p.status === 'fulfilled' ? p.value : [],
      );
      if (!total) return rows;
      if (total.rows?.[0])
        reconcile(rows, total.rows[0], q.metrics as string[]);
      else if (rows.length) throw new Error('分片明细与汇总不一致');
      return rows;
    }
    let selected: { field: string; groups: DorisRow[] } | undefined;
    const candidates = [...dimensions].sort((a, b) => {
      const rank = (field: string) =>
        field === 'buyer_alias'
          ? 0
          : field === 'country_code'
            ? 1
            : field.endsWith('_name')
              ? 3
              : 2;
      return rank(a) - rank(b);
    });
    for (const field of candidates) {
      if (Object.hasOwn(filters, field)) continue;
      if (
        field.endsWith('_name') &&
        dimensions.includes(field.replace(/_name$/, '_id'))
      )
        continue;
      const manifest = await run({ ...q, dimensions: [field] });
      if (
        saturated(manifest) ||
        (manifest.rows?.length || 0) < 2 ||
        manifest.rows.some((r) => r[field] == null)
      )
        continue;
      if (!selected || manifest.rows!.length < selected.groups.length)
        selected = { field, groups: manifest.rows! };
      if (selected.groups.length <= 4) break;
    }
    if (selected) {
      const { field, groups } = selected;
      // Large paid reports can contain hundreds of campaigns. Use disjoint
      // IN lists, then check every campaign against its own manifest total.
      const batchSize =
        field === 'campaign_id' && groups.length > 8 && detailLimit === 4000
          ? 24
          : 1;
      const batches: DorisRow[][] = [];
      for (let i = 0; i < groups.length; i += batchSize)
        batches.push(groups.slice(i, i + batchSize));
      const results: DorisRow[][] = new Array(batches.length);
      let cursor = 0;
      let failed = false;
      let singleCampaignsOnly = false;
      const worker = async () => {
        while (!failed && cursor < batches.length) {
          const index = cursor++;
          const batch = batches[index];
          if (singleCampaignsOnly && batch.length > 1) {
            batches.push(...batch.map((group) => [group]));
            continue;
          }
          const ids = batch.map((group) => group[field]);
          try {
            const part = await read(
              {
                ...q,
                filters_json: JSON.stringify({
                  ...filters,
                  [field]: ids.length === 1 ? ids[0] : ids,
                }),
              },
              true,
            );
            if (batch.length === 1)
              reconcile(part, batch[0], q.metrics as string[]);
            else {
              const buckets = new Map(
                ids.map((id) => [String(id), [] as DorisRow[]]),
              );
              if (buckets.size !== ids.length)
                throw new Error('广告系列清单重复');
              for (const row of part) {
                const bucket = buckets.get(String(row[field]));
                if (!bucket) throw new Error('广告系列超出分片范围');
                bucket.push(row);
              }
              for (const group of batch) {
                const rows = buckets.get(String(group[field]))!;
                if (!rows.length) throw new Error('广告系列分片缺失');
                reconcile(rows, group, q.metrics as string[]);
              }
            }
            results[index] = part;
          } catch (error) {
            if (batch.length > 1 && queryRejection(error)) {
              // Keep the same two workers, budget and per-campaign totals.
              singleCampaignsOnly = true;
              batches.push(...batch.map((group) => [group]));
              continue;
            }
            failed = true;
            throw error;
          }
        }
      };
      // Await both workers even on failure; never publish partial shards.
      const finished = await Promise.allSettled([worker(), worker()]);
      const error = finished.find((r) => r.status === 'rejected');
      if (error?.status === 'rejected') throw error.reason;
      return results.flat();
    }
    throw new Error(
      '明细达到返回上限且无法安全分片；未发布截断数据，请缩小范围',
    );
  };
  if (
    JSON.stringify(args.dimensions) ===
      JSON.stringify(optimizerReportDimensions) &&
    (args.dataset === 'bi_ads.ads_paid_acquisition_daily' ||
      args.dataset === 'bi_ads.ads_paid_acquisition_cohort_metric')
  ) {
    const filters = JSON.parse(String(args.filters_json || '{}'));
    if (!Object.hasOwn(filters, 'app_id')) {
      // The same control totals can partition a rejected broad detail read.
      const control = await run({ ...args, dimensions: ['app_id'] }).catch(
        (error: unknown) => {
          if (!queryRejection(error)) throw error;
          return undefined;
        },
      );
      if (control && !saturated(control))
        return verifiedOptimizerRows(
          control.rows || [],
          args.metrics as string[],
          (appId) =>
            read(
              appId === undefined
                ? args
                : {
                    ...args,
                    filters_json: JSON.stringify({ ...filters, app_id: appId }),
                  },
              true,
            ),
        );
    }
  }
  const before = await run({ ...args, dimensions: [] });
  if (saturated(before) || (before.rows?.length || 0) > 1)
    throw new Error('无法确认汇总口径');
  const rows = await read(args, true);
  if (before.rows?.[0])
    reconcile(rows, before.rows[0], args.metrics as string[]);
  else if (rows.length) throw new Error('明细与汇总行数不一致，请重试');
  return rows;
}
async function verifiedOptimizerRows(
  groups: DorisRow[],
  metrics: string[],
  read: (appId?: unknown) => Promise<DorisRow[]>,
): Promise<DorisRow[]> {
  const buckets = new Map<string, DorisRow[]>();
  for (const group of groups) {
    const key = String(group.app_id);
    if (
      group.app_id === undefined ||
      buckets.has(key) ||
      metrics.some((metric) => !Object.hasOwn(group, metric))
    )
      throw new Error('优化师报表的产品汇总不完整或重复');
    buckets.set(key, []);
  }
  let rows: DorisRow[];
  try {
    rows = await read();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !toolFailure.test(error.message) ||
      !retryWithNewSession(error) ||
      !groups.length ||
      groups.some((group) => !/^\d+$/.test(String(group.app_id)))
    )
      throw error;
    rows = [];
    for (const group of groups) {
      const slice = await read(group.app_id).catch((failure: unknown) => {
        const reason = failure instanceof Error ? failure.message : '查询失败';
        throw new Error(`产品 ${group.app_id} · ${reason}`);
      });
      if (slice.some((row) => String(row.app_id) !== String(group.app_id)))
        throw new Error('优化师明细超出产品范围');
      for (const row of slice) rows.push(row);
    }
  }
  for (const row of rows) {
    const bucket = buckets.get(String(row.app_id));
    if (!bucket || !Object.hasOwn(row, 'buyer_alias'))
      throw new Error('优化师明细缺少归属或超出产品范围');
    bucket.push(row);
  }
  for (const group of groups) {
    const bucket = buckets.get(String(group.app_id))!;
    if (!bucket.length) throw new Error('优化师明细缺少产品，请重试');
    reconcile(bucket, group, metrics);
  }
  return rows;
}

function reconcile(rows: DorisRow[], total: DorisRow, metrics: string[]): void {
  for (const key of metrics) {
    if (total[key] == null) continue;
    const values = rows.map((r) => r[key]);
    if (
      values.some(
        (v) => v === undefined || (v !== null && !Number.isFinite(Number(v))),
      )
    )
      throw new Error(`${key} 明细缺失`);
    const actual = values.reduce<number>((n, v) => n + Number(v || 0), 0),
      expected = Number(total[key]);
    if (
      !Number.isFinite(expected) ||
      Math.abs(actual - expected) > Math.max(0.01, Math.abs(expected) * 0.00001)
    )
      throw new Error(
        `${key} 明细与汇总不一致（可能更新中）；保留旧缓存，请重试`,
      );
  }
}
