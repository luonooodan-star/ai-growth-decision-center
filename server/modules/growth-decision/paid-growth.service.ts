import { BadRequestException, Injectable } from '@nestjs/common';
import { LocalDatabaseService } from '@server/database/local-database.service';
import { BI_DIMENSIONS } from '@shared/paid-growth';
import {
  campaignMediaById,
  classifiedMediaPart,
  isFacebookMedia,
  normalizePaidMedia,
} from '@shared/paid-media-channel';
import {
  BI_LEVELS,
  BI_SOURCES,
  OPTIMIZER_TOTALS_CACHE,
  campaignHistoryDates,
  type BiCampaignHistoryQuery,
  type BiDay,
  type BiPart,
  type BiProduct,
  type BiQuery,
  type BiSource,
} from '@shared/paid-growth.interface';
import { GrowthDataFetchService } from './growth-data-fetch.service';
import { GrowthDecisionService } from './growth-decision.service';
import {
  completeBiQuery,
  optimizerReportDimensions,
  pairedD0Source,
} from './paid-growth-query';
import { personalScopeKey } from '../../common/utils/personal-doris';
import { centerIdentity } from '../../common/utils/center-identity';
import { readCenterRole } from '../../common/utils/center-role';

const DAILY = 'bi_ads.ads_paid_acquisition_daily';
const COHORT = 'bi_ads.ads_paid_acquisition_cohort_metric';
const dailyMetrics = [
  'spend',
  'impressions',
  'media_clicks',
  'media_installs',
  'adjust_installs',
];
// Stable source grouping lets BI and adjustment share verified raw cache keys,
// independent of the order of display columns. Campaign names identify W2A.
export function paidReportDimensions(
  levels: BiQuery['level'][],
  includeBuyer = false,
) {
  const selected = new Set(levels);
  if (includeBuyer) selected.add('optimizers');
  const ordered = [
    'adgroups',
    'creatives',
    'optimizers',
    'countries',
    'designers',
  ] as const;
  return [
    ...new Set([
      'app_id',
      'app_name',
      'media_source',
      ...BI_DIMENSIONS.campaigns,
      ...ordered
        .filter((level) => selected.has(level))
        .flatMap((level) => BI_DIMENSIONS[level]),
    ]),
  ];
}
export function biQueryLevels(q: BiQuery): BiQuery['level'][] {
  if (!q.levels) return [q.level];
  if (typeof q.levels !== 'string')
    throw new BadRequestException('查看维度无效');
  const levels = q.levels.split(',');
  if (
    !levels.length ||
    levels.length > 8 ||
    levels.some(
      (level) => !Object.hasOwn(BI_LEVELS, level) || level === 'overall',
    ) ||
    new Set(levels).size !== levels.length
  )
    throw new BadRequestException('查看维度无效');
  if (levels[0] !== q.level) throw new BadRequestException('查看维度无效');
  return levels as BiQuery['level'][];
}
export function validateBiQuery(q: BiQuery): void {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(q.date || '') ||
    !Number.isFinite(Date.parse(q.date)) ||
    new Date(q.date).toISOString().slice(0, 10) !== q.date
  )
    throw new BadRequestException('日期无效');
  if (!Object.hasOwn(BI_LEVELS, q.level))
    throw new BadRequestException('不支持的查看维度');
  biQueryLevels(q);
  if (q.appId && (!/^\d+$/.test(q.appId) || Number(q.appId) <= 0))
    throw new BadRequestException('产品 ID 无效');
  if (q.media && (typeof q.media !== 'string' || q.media.length > 100))
    throw new BadRequestException('渠道无效');
}

@Injectable()
export class PaidGrowthService {
  private readonly pending = new Map<string, Promise<BiPart>>();
  private readonly syncPending = new Map<string, Promise<BiProduct[]>>();
  private async query(args: Record<string, unknown>) {
    // All consumers share the bounded/fair gate in GrowthDataFetchService.
    // An extra unbounded FIFO here hides requests from its fairness policy.
    return this.fetcher.queryMetric(args, 4000);
  }
  constructor(
    private readonly database: LocalDatabaseService,
    private readonly fetcher: GrowthDataFetchService,
    private readonly growth: GrowthDecisionService,
  ) {}

  async day(q: BiQuery, progress?: (message: string) => void): Promise<BiDay> {
    validateBiQuery(q);
    const username = centerIdentity.getStore();
    const designer = username
      ? (await readCenterRole(username)) === 'designer'
      : false;
    const levels = biQueryLevels(q);
    const retryParts =
      typeof q.retryParts === 'string' ? q.retryParts.split(',') : [];
    if (
      q.retryParts !== undefined &&
      (q.refresh !== '1' ||
        !retryParts.length ||
        new Set(retryParts).size !== retryParts.length ||
        retryParts.some(
          (part) => !BI_SOURCES.some((source) => source === part),
        ))
    )
      throw new BadRequestException('重试指标无效');
    const filters = {
      ...(q.appId ? { app_id: Number(q.appId) } : {}),
      ...(q.media && !isFacebookMedia(q.media)
        ? { media_source: q.media }
        : {}),
    };
    const base = { start_date: q.date, end_date: q.date };
    const dailyOnly = designer || levels.includes('adgroups');
    // The all-channel optimizer table sums across campaigns. Other views still
    // need campaign names to identify Facebook Web, including channel filters.
    const compact =
      !!q.levels &&
      !q.media &&
      levels.includes('optimizers') &&
      levels.every((level) => level === 'products' || level === 'optimizers');
    const readPart = async (
      name: BiSource,
      args: Record<string, unknown>,
      source?: Parameters<typeof completeBiQuery>[0],
    ) => {
      const reuse = retryParts.length > 0 && !retryParts.includes(name);
      const result = await this.part(
        compact
          ? {
              ...args,
              dimensions: optimizerReportDimensions,
            }
          : args,
        q.refresh === '1' && !reuse,
        reuse ? Infinity : 300000,
        compact ? OPTIMIZER_TOTALS_CACHE : '',
        false,
        source,
      );
      if (compact && result.state === 'missing') {
        // Read previous releases' verified cache without launching a wide query.
        const previous = await this.part(args, false, 300000, '', true);
        if (previous.updatedAt)
          return {
            ...previous,
            state: 'stale' as const,
            message: result.message,
          };
      }
      return result;
    };
    progress?.(
      dailyOnly ? '正在读取消耗和安装' : '正在读取消耗、安装和 D0 收入及事件',
    );
    const dailyRequest = readPart('daily', {
      ...base,
      dimensions: paidReportDimensions(levels, !designer),
      dataset: DAILY,
      metrics: dailyMetrics,
      filters_json: JSON.stringify(filters),
    });
    // Cohort source has no adgroup dimension. Never read revenue for designers.
    if (dailyOnly) {
      const daily = classifiedMediaPart(await dailyRequest, q.media);
      const unsupported: BiPart = {
        rows: [],
        state: 'unsupported',
        ...(designer
          ? {}
          : {
              message: 'cohort 数据源不提供广告组维度；D0 指标请在系列级查看',
            }),
      };
      return {
        date: q.date,
        level: q.level,
        ...(q.levels ? { levels } : {}),
        scopeAppId: q.appId ? Number(q.appId) : undefined,
        daily,
        revenue: unsupported,
        events: unsupported,
      };
    }
    const cohort = {
      ...base,
      dimensions: paidReportDimensions(levels),
      dataset: COHORT,
      metrics: ['metric_value'],
    };
    const mature = {
      ...filters,
      cohort_index: 0,
      cohort_unit: 'D',
    };
    const source = pairedD0Source((args) => this.query(args));
    const readMetric = (metric_id: 'revenue' | 'revenue_events') =>
      readPart(
        metric_id === 'revenue' ? 'revenue' : 'events',
        {
          ...cohort,
          filters_json: JSON.stringify({ ...mature, metric_id }),
        },
        source,
      );
    const [dailyRaw, revenueRaw, eventsRaw] = await Promise.all([
      dailyRequest,
      readMetric('revenue'),
      readMetric('revenue_events'),
    ]);
    const daily = classifiedMediaPart(dailyRaw, q.media);
    const campaignChannels = ['fresh', 'cached'].includes(dailyRaw.state)
      ? campaignMediaById(dailyRaw.rows)
      : undefined;
    const revenue = classifiedMediaPart(revenueRaw, q.media, campaignChannels);
    const events = classifiedMediaPart(eventsRaw, q.media, campaignChannels);
    return {
      date: q.date,
      level: q.level,
      ...(q.levels ? { levels } : {}),
      scopeAppId: q.appId ? Number(q.appId) : undefined,
      daily,
      revenue,
      events,
    };
  }

  async campaignHistory(q: BiCampaignHistoryQuery): Promise<BiDay[]> {
    validateBiQuery({
      date: q.endDate,
      level: 'campaigns',
      appId: q.appId,
      media: q.media,
    });
    if (
      typeof q.appId !== 'string' ||
      !q.appId ||
      !q.media ||
      typeof q.campaignId !== 'string' ||
      !q.campaignId.trim() ||
      q.campaignId.length > 256
    )
      throw new BadRequestException('请指定产品、渠道和广告系列 ID');
    const dates = campaignHistoryDates(q.endDate);
    const username = centerIdentity.getStore();
    const designer = username
      ? (await readCenterRole(username)) === 'designer'
      : false;
    const filters = {
      app_id: Number(q.appId),
      campaign_id: q.campaignId,
      ...(isFacebookMedia(q.media) ? {} : { media_source: q.media }),
    };
    const unsupported: BiPart = { state: 'unsupported', rows: [] };
    const readRange = (dateField: 'report_date' | 'install_date') => {
      const daily = dateField === 'report_date';
      return this.part(
        {
          start_date: dates[0],
          end_date: q.endDate,
          dataset: daily ? DAILY : COHORT,
          dimensions: [
            dateField,
            ...paidReportDimensions(['campaigns'], daily && !designer),
          ],
          metrics: daily ? dailyMetrics : ['metric_value'],
          filters_json: JSON.stringify(
            daily
              ? filters
              : {
                  ...filters,
                  cohort_unit: 'D',
                  cohort_index: 0,
                  metric_id: 'revenue',
                },
          ),
        },
        false,
        300000,
        'campaign-history:',
        false,
        async (args) => {
          const result = await this.query(args);
          const dimensions = args.dimensions as string[];
          if (
            result.rows?.some(
              (row) =>
                (dimensions.includes(dateField) &&
                  !dates.includes(String(row[dateField]))) ||
                (dimensions.includes('campaign_id') &&
                  String(row.campaign_id) !== q.campaignId) ||
                (dimensions.includes('app_id') &&
                  String(row.app_id) !== q.appId),
            )
          )
            throw new Error(
              'Doris 返回的日期、产品或系列与查询范围不一致，请重试',
            );
          return result;
        },
      );
    };
    const [daily, revenue] = await Promise.all([
      readRange('report_date'),
      designer ? unsupported : readRange('install_date'),
    ]);
    const forDate = (part: BiPart, field: string, date: string): BiPart => ({
      ...part,
      rows: part.rows.filter((row) => row[field] === date),
    });
    return dates.map((date) => {
      const delivery = forDate(daily, 'report_date', date);
      const channels = ['fresh', 'cached'].includes(delivery.state)
        ? campaignMediaById(delivery.rows)
        : undefined;
      return {
        date,
        level: 'campaigns',
        scopeAppId: Number(q.appId),
        daily: classifiedMediaPart(delivery, q.media),
        revenue: classifiedMediaPart(
          forDate(revenue, 'install_date', date),
          q.media,
          channels,
        ),
        events: unsupported,
      };
    });
  }

  /** Lightweight all-channel spend for the adjustment overview; shares the BI day cache. */
  channelSpend(date: string, appId: string): Promise<BiPart> {
    validateBiQuery({ date, appId, level: 'channels' });
    if (!appId) throw new BadRequestException('请先选择产品');
    const username = centerIdentity.getStore();
    return (
      username ? readCenterRole(username) : Promise.resolve('operator' as const)
    )
      .then((role) =>
        this.part(
          {
            start_date: date,
            end_date: date,
            dimensions: paidReportDimensions(['channels'], role !== 'designer'),
            dataset: DAILY,
            metrics: [
              'spend',
              'impressions',
              'media_clicks',
              'media_installs',
              'adjust_installs',
            ],
            filters_json: JSON.stringify({ app_id: Number(appId) }),
          },
          false,
        ),
      )
      .then((raw) => {
        const part = classifiedMediaPart(raw);
        const rows = part.rows.filter((row) => String(row.app_id) === appId);
        return rows.length === part.rows.length
          ? part
          : {
              ...part,
              rows,
              message: [
                part.message,
                `已排除 ${part.rows.length - rows.length} 条其他产品的数据`,
              ]
                .filter(Boolean)
                .join('；'),
            };
      });
  }

  part(
    args: Record<string, unknown>,
    refresh: boolean,
    ttl = 300000,
    namespace = '',
    cacheOnly = false,
    source: Parameters<typeof completeBiQuery>[0] = (args) => this.query(args),
  ): Promise<BiPart> {
    const key = personalScopeKey() + ':' + namespace + JSON.stringify(args);
    const readCache = (): BiPart | undefined => {
      const raw = this.database.getBiCache(key);
      return raw ? JSON.parse(raw) : undefined;
    };
    // A large creative snapshot only needs decoding on forced reads if Doris fails.
    const cache = !refresh || cacheOnly ? readCache() : undefined;
    if (cacheOnly)
      return Promise.resolve(
        cache
          ? {
              ...cache,
              state:
                cache.updatedAt &&
                Date.now() - Date.parse(cache.updatedAt) < ttl
                  ? 'cached'
                  : 'stale',
            }
          : { rows: [], state: 'missing', message: '暂无缓存，等待抓取' },
      );
    if (
      !refresh &&
      cache?.updatedAt &&
      Date.now() - Date.parse(cache.updatedAt) < ttl
    )
      return Promise.resolve({ ...cache, state: 'cached' });
    const existing = this.pending.get(key);
    if (existing) return existing;
    const promise = (async (): Promise<BiPart> => {
      try {
        const rows = await completeBiQuery(source, args);
        const part: BiPart = {
          rows,
          state: 'fresh',
          updatedAt: new Date().toISOString(),
        };
        this.database.saveBiCache(key, JSON.stringify(part), part);
        return part;
      } catch (error: unknown) {
        const previous = refresh ? readCache() : cache;
        return {
          rows: previous?.rows || [],
          updatedAt: previous?.updatedAt,
          state: previous ? 'stale' : 'missing',
          message: error instanceof Error ? error.message : 'Doris 查询失败',
        };
      } finally {
        this.pending.delete(key);
      }
    })();
    this.pending.set(key, promise);
    return promise;
  }

  async products(): Promise<BiProduct[]> {
    const end = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Shanghai',
    });
    const start = new Date(Date.parse(end) - 29 * 86400000)
      .toISOString()
      .slice(0, 10);
    const part = await this.part(
      {
        dataset: DAILY,
        start_date: start,
        end_date: end,
        dimensions: ['app_id', 'app_name', 'media_source'],
        metrics: ['spend'],
        filters_json: '{}',
      },
      false,
    );
    if (part.state === 'missing' || part.state === 'stale')
      throw new BadRequestException(part.message || '产品发现失败，请稍后重试');
    const catalog = this.database.listProducts();
    const products = part.rows
      .filter((r) => Number(r.app_id) > 0 && r.app_name && r.media_source)
      .map((row) => {
        const appId = Number(row.app_id),
          name = String(row.app_name),
          channel = normalizePaidMedia(String(row.media_source));
        const product = catalog.find(
          (p) =>
            p.channel.toLowerCase() === channel.toLowerCase() &&
            (p.dorisAppId === appId ||
              (!p.dorisAppId &&
                (p.name === name ||
                  (p.name.toLowerCase() === 'wingslite' &&
                    name === 'WingsLite(Android)')))),
        );
        return {
          appId,
          name,
          channel,
          spend: Number(row.spend),
          productId: product?.id,
        };
      });
    // The discovery query has no campaign name, so it cannot allocate W2A
    // spend. Expose Web as a selectable scope without inventing a spend value.
    const result = new Map<string, BiProduct>();
    for (const product of products)
      result.set(`${product.appId}:${product.channel}`, product);
    for (const product of products) {
      if (product.channel !== 'facebook') continue;
      const key = `${product.appId}:facebook_web`;
      if (result.has(key)) continue;
      const web = catalog.find(
        (p) =>
          p.dorisAppId === product.appId &&
          p.channel.toLowerCase() === 'facebook_web',
      );
      result.set(key, {
        ...product,
        channel: 'facebook_web',
        spend: 0,
        productId: web?.id,
      });
    }
    return [...result.values()];
  }

  async buyerChannelOptions() {
    const rows = await this.database.getBuyerChannelOptions();
    return rows.filter((row) => [3, 12].includes(row.appId));
  }

  /** Dropdown metadata is local/cached; opening the page never starts Doris work. */
  async productOptions(): Promise<BiProduct[]> {
    const catalog = this.database.listMetricStandards();
    const result = new Map<string, BiProduct>();
    for (const product of catalog) {
      if (!product.dorisAppId) continue;
      const channel = normalizePaidMedia(product.channel);
      result.set(`${product.dorisAppId}:${channel}`, {
        appId: product.dorisAppId,
        name: product.name,
        channel,
        spend: 0,
        productId: product.id,
      });
    }
    const end = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Shanghai',
    });
    const start = new Date(Date.parse(end) - 29 * 86400000)
      .toISOString()
      .slice(0, 10);
    const cached = await this.part(
      {
        dataset: DAILY,
        start_date: start,
        end_date: end,
        dimensions: ['app_id', 'app_name', 'media_source'],
        metrics: ['spend'],
        filters_json: '{}',
      },
      false,
      300000,
      '',
      true,
    );
    for (const row of cached.rows) {
      const appId = Number(row.app_id);
      if (!Number.isFinite(appId) || appId <= 0 || !row.app_name) continue;
      const channel = normalizePaidMedia(String(row.media_source || ''));
      if (!channel) continue;
      const key = `${appId}:${channel}`;
      result.set(key, {
        appId,
        name: String(row.app_name),
        channel,
        spend: Number(row.spend || 0),
        productId: result.get(key)?.productId,
      });
    }
    for (const product of [...result.values()]) {
      if (product.channel !== 'facebook') continue;
      const key = `${product.appId}:facebook_web`;
      if (!result.has(key))
        result.set(key, { ...product, channel: 'facebook_web', spend: 0 });
    }
    return [...result.values()];
  }

  syncProducts(): Promise<BiProduct[]> {
    const scope = personalScopeKey();
    const existing = this.syncPending.get(scope);
    if (existing) return existing;
    const pending = this.registerProducts().finally(() => {
      this.syncPending.delete(scope);
    });
    this.syncPending.set(scope, pending);
    return pending;
  }
  private async registerProducts(): Promise<BiProduct[]> {
    const products = await this.products();
    for (const found of products) {
      if (found.spend <= 0) continue;
      const existing = found.productId
        ? this.database.getProduct(found.productId)
        : undefined;
      if (existing) {
        if (!existing.dorisAppId)
          this.database.saveProduct({ ...existing, dorisAppId: found.appId });
        continue;
      }
      const product = await this.growth.createProduct(
        {
          name: found.name,
          channel: found.channel,
          targetMetric: 'd0_roas',
          dorisSource: DAILY,
        },
        'growth',
      );
      this.database.saveProduct({ ...product, dorisAppId: found.appId });
      found.productId = product.id;
    }
    return products;
  }
}
