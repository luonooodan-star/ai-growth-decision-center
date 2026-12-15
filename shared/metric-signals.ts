import type { GrowthMetricDefinition, GrowthProduct } from './api.interface';
import type { BiRow } from './paid-growth.interface';

export type MetricStandardProduct = Pick<
  GrowthProduct,
  'id' | 'name' | 'channel' | 'dorisAppId' | 'metrics'
>;
export type MetricLibraryProduct = MetricStandardProduct &
  Pick<GrowthProduct, 'latestMetricValues'>;
export interface MetricSignal {
  state: 'bad' | 'good' | 'unknown';
  label: string;
  standard?: number;
}
// Only an unambiguous product/channel pair may supply a standard.
export function indexStandards(products: MetricStandardProduct[]) {
  const index = new Map<string, MetricStandardProduct | undefined>();
  const key = (id: number, channel: string) =>
    String(id) + ':' + channel.toLowerCase();
  for (const product of products) {
    if (!product.dorisAppId) continue;
    const id = key(product.dorisAppId, product.channel);
    index.set(id, index.has(id) ? undefined : product);
  }
  return (appId: number, media: string) => index.get(key(appId, media));
}
export function biMetricSignal(
  row: BiRow,
  key: keyof BiRow,
  products: MetricStandardProduct[] | ReturnType<typeof indexStandards>,
): MetricSignal {
  const metricKey = { d0Roas: 'd0_roas', cpi: 'cpi', cpm: 'ecpm' }[
    key as string
  ];
  if (!metricKey) return { state: 'unknown', label: '未配置唯一产品/渠道标准' };
  const lookup =
    typeof products === 'function' ? products : indexStandards(products);
  const metric: GrowthMetricDefinition | undefined = lookup(
    row.appId,
    row.media,
  )?.metrics.find((m) => m.key === metricKey);
  const value = row[key];
  if (
    !metric ||
    metric.standardValue === undefined ||
    !Number.isFinite(metric.standardValue)
  )
    return { state: 'unknown', label: '未配置唯一产品/渠道标准' };
  const standard = metric.standardValue * (metric.unit === 'percent' ? 100 : 1);
  if (typeof value !== 'number' || !Number.isFinite(value))
    return { state: 'unknown', label: '数据未返回，不作判断', standard };
  const good =
    metric.direction === 'higher' ? value >= standard : value <= standard;
  return {
    state: good ? 'good' : 'bad',
    standard,
    label: `${good ? '达标' : '未达标'} · 标准 ${metric.direction === 'higher' ? '≥' : '≤'} ${standard}${metric.unit === 'percent' ? '%' : ''}`,
  };
}
