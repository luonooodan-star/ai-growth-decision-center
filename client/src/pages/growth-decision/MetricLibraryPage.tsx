import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchMetricCatalog, temporaryReadError } from '@/api/bi-standards';
import { useStandardsCatalog } from './BiStandards';
import type { MetricLibraryProduct } from '@shared/metric-signals';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  Gauge,
  RefreshCw,
  Save,
} from 'lucide-react';

import type {
  GrowthMetricDefinition,
  GrowthMetricKey,
  GrowthProduct,
  UpdateMetricStandardItem,
} from '@shared/api.interface';

import { growthDecision } from '@/api';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface MetricDraft {
  standardValue: string;
  lowerBound: string;
  upperBound: string;
}

type MetricDrafts = Record<GrowthMetricKey, MetricDraft>;

const EMPTY_DRAFTS: MetricDrafts = {
  cpi: { standardValue: '', lowerBound: '', upperBound: '' },
  cpa: { standardValue: '', lowerBound: '', upperBound: '' },
  d0_roas: { standardValue: '', lowerBound: '', upperBound: '' },
  ecpm: { standardValue: '', lowerBound: '', upperBound: '' },
  retention_d1: { standardValue: '', lowerBound: '', upperBound: '' },
  ipu: { standardValue: '', lowerBound: '', upperBound: '' },
  arpu: { standardValue: '', lowerBound: '', upperBound: '' },
};

const ACTUAL_SOURCE_LABEL: Record<
  GrowthMetricDefinition['availability'],
  string
> = {
  direct: 'Doris 直取',
  derived: 'Doris 数据计算',
  pending: '实际值待接入',
};

const displayValue = (
  metric: GrowthMetricDefinition,
  value?: number,
): string => {
  if (value === undefined) return '';
  return metric.unit === 'percent'
    ? String(Number((value * 100).toFixed(4)))
    : String(value);
};

const metricUnit = (metric: GrowthMetricDefinition): string => {
  if (metric.unit === 'usd') return 'USD';
  if (metric.unit === 'percent') return '%';
  return '数值';
};

const actualValue = (
  metric: GrowthMetricDefinition,
  value?: number,
): string => {
  if (value === undefined) return '尚无抓取值';
  if (metric.unit === 'usd') return `$${value.toFixed(3)}`;
  if (metric.unit === 'percent') return `${(value * 100).toFixed(2)}%`;
  return value.toFixed(3);
};

const draftsFromProduct = (product?: MetricLibraryProduct): MetricDrafts => {
  const result: MetricDrafts = {
    cpi: { ...EMPTY_DRAFTS.cpi },
    cpa: { ...EMPTY_DRAFTS.cpa },
    d0_roas: { ...EMPTY_DRAFTS.d0_roas },
    ecpm: { ...EMPTY_DRAFTS.ecpm },
    retention_d1: { ...EMPTY_DRAFTS.retention_d1 },
    ipu: { ...EMPTY_DRAFTS.ipu },
    arpu: { ...EMPTY_DRAFTS.arpu },
  };
  product?.metrics.forEach((metric: GrowthMetricDefinition): void => {
    result[metric.key] = {
      standardValue: displayValue(metric, metric.standardValue),
      lowerBound: displayValue(metric, metric.lowerBound),
      upperBound: displayValue(metric, metric.upperBound),
    };
  });
  return result;
};

const MetricLibraryPage = () => {
  const { publish, snapshot } = useStandardsCatalog();
  const [products, setProducts] = useState<MetricLibraryProduct[]>(
    () => snapshot.standards,
  );
  const [readError, setReadError] = useState('');
  const inFlight = useRef<AbortController | null>(null);
  const [productId, setProductId] = useState<string>(
    () => snapshot.standards[0]?.id || '',
  );
  const [draftsByProduct, setDraftsByProduct] = useState<
    Record<string, MetricDrafts>
  >({});
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [success, setSuccess] = useState<string>('');

  const read = useCallback(async () => {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    setReadError('');
    try {
      const catalog = await fetchMetricCatalog<MetricLibraryProduct>(
        '/api/growth-decision/bi/metric-library',
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setProducts(catalog);
      setProductId((current) =>
        catalog.some((p) => p.id === current) ? current : catalog[0]?.id || '',
      );
      setReadError('');
      publish(catalog);
    } catch (error) {
      if (controller.signal.aborted) return;
      const temporary = temporaryReadError(error);
      if (!temporary) {
        publish();
        setProducts([]);
        setProductId('');
      }
      setReadError(
        temporary
          ? '指标库暂时无法读取，可手动重试。投放查询可继续使用。'
          : '指标库读取失败，请检查当前登录及访问权限。',
      );
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setLoading(false);
      }
    }
  }, [publish]);
  useEffect(() => {
    void read();
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [read]);

  const product = products.find((item) => item.id === productId);
  const drafts = draftsByProduct[productId] ?? draftsFromProduct(product);
  const changeProduct = (nextProductId: string): void => {
    setProductId(nextProductId);
    setError('');
    setSuccess('');
  };

  const changeDraft = (
    key: GrowthMetricKey,
    field: keyof MetricDraft,
    value: string,
  ): void => {
    setDraftsByProduct((current) => {
      const edited = current[productId] ?? drafts;
      return {
        ...current,
        [productId]: { ...edited, [key]: { ...edited[key], [field]: value } },
      };
    });
    setSuccess('');
  };

  const parseInput = (
    metric: GrowthMetricDefinition,
    value: string,
  ): number | undefined => {
    if (!value.trim()) return undefined;
    const parsed: number = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`${metric.label} 只能填写大于或等于 0 的数字`);
    }
    return metric.unit === 'percent' ? parsed / 100 : parsed;
  };

  const saveStandards = async (): Promise<void> => {
    if (!product || saving || loading || readError) return;
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const metrics: UpdateMetricStandardItem[] = product.metrics.map(
        (metric: GrowthMetricDefinition): UpdateMetricStandardItem => ({
          key: metric.key,
          standardValue: parseInput(metric, drafts[metric.key].standardValue),
          lowerBound: parseInput(metric, drafts[metric.key].lowerBound),
          upperBound: parseInput(metric, drafts[metric.key].upperBound),
        }),
      );
      const updated: GrowthProduct = await growthDecision.updateMetricStandards(
        product.id,
        { metrics },
      );
      const next = products.map((item) =>
        item.id === updated.id ? updated : item,
      );
      setProducts(next);
      publish(next);
      setDraftsByProduct(({ [updated.id]: saved, ...remaining }) => remaining);
      setSuccess('指标标准已保存，下一次 Doris 抓取会按上下界自动比对。');
    } catch (requestError: unknown) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : '指标标准保存失败',
      );
    } finally {
      setSaving(false);
    }
  };

  const readOnly = saving || loading || !!readError;
  return (
    <div className="mx-auto max-w-[1540px] px-5 py-8 lg:px-8">
      <section className="flex flex-col justify-between gap-5 md:flex-row md:items-end">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium text-blue-700">
            <Gauge className="size-4" /> PRODUCT METRIC LIBRARY
          </div>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-950">
            产品指标标准库
          </h1>
          <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-500">
            人工录入产品标准值、正常下界和正常上界。Doris 每次抓取后按
            Campaign、广告组实际值交叉比对，低于下界或高于上界的记录进入异常队列。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={productId}
            onValueChange={changeProduct}
            disabled={saving}
          >
            <SelectTrigger className="w-64 bg-white">
              <SelectValue placeholder="选择产品" />
            </SelectTrigger>
            <SelectContent>
              {products.map((item: MetricLibraryProduct) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name} · {item.channel.toUpperCase()}
                  {products.some(
                    (other) =>
                      other.id !== item.id &&
                      other.name === item.name &&
                      other.channel === item.channel,
                  )
                    ? ' · ' +
                      (item.dorisAppId ?? '') +
                      ' / ' +
                      item.id.slice(-6)
                    : ''}
                  {draftsByProduct[item.id] ? ' · 有草稿' : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            onClick={() => void saveStandards()}
            disabled={readOnly || !product}
          >
            {saving ? (
              <RefreshCw className="size-4 animate-spin" />
            ) : (
              <Save className="size-4" />
            )}
            保存标准
          </Button>
        </div>
      </section>

      {loading && (
        <p role="status" className="mt-4 text-sm text-slate-500">
          {products.length
            ? '已显示上次读取的标准，核对最新值后可编辑。'
            : '正在读取指标标准…'}
        </p>
      )}
      {readError && (
        <Alert className="mt-5">
          <AlertTitle>指标库读取未完成</AlertTitle>
          <AlertDescription>
            {readError}
            {products.length > 0 && ' 下方为上次读取的标准，暂时只读。'}{' '}
            <Button variant="outline" size="sm" onClick={() => void read()}>
              重试读取
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {error ? (
        <Alert variant="destructive" className="mt-5">
          <AlertCircle className="size-4" />
          <AlertTitle>保存未完成</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {success ? (
        <Alert variant="success" className="mt-5">
          <CheckCircle2 className="size-4" />
          <AlertTitle>保存成功</AlertTitle>
          <AlertDescription>{success}</AlertDescription>
        </Alert>
      ) : null}

      <section className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {product?.metrics.map((metric: GrowthMetricDefinition) => {
          const draft: MetricDraft = drafts[metric.key];
          const thresholdRule: string =
            '实际值低于下界或高于上界时判为异常；任一边留空则不检测该方向。';
          return (
            <Card
              key={metric.key}
              className="border-slate-200 bg-white shadow-none"
            >
              <CardHeader>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <CardTitle className="text-base">{metric.label}</CardTitle>
                    <CardDescription className="mt-1">
                      {metric.description}
                    </CardDescription>
                  </div>
                  <Badge
                    variant={
                      metric.availability === 'pending'
                        ? 'outline'
                        : 'secondary'
                    }
                  >
                    {ACTUAL_SOURCE_LABEL[metric.availability]}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="text-xs font-medium text-slate-600">
                    标准值（{metricUnit(metric)}）
                    <Input
                      disabled={readOnly}
                      className="mt-2"
                      type="number"
                      min="0"
                      step="any"
                      value={draft.standardValue}
                      onChange={(event) =>
                        changeDraft(
                          metric.key,
                          'standardValue',
                          event.target.value,
                        )
                      }
                      placeholder="手动录入"
                    />
                  </label>
                  <label className="text-xs font-medium text-slate-600">
                    正常下界（{metricUnit(metric)}）
                    <Input
                      disabled={readOnly}
                      className="mt-2"
                      type="number"
                      min="0"
                      step="any"
                      value={draft.lowerBound}
                      onChange={(event) =>
                        changeDraft(
                          metric.key,
                          'lowerBound',
                          event.target.value,
                        )
                      }
                      placeholder="留空不检测偏低"
                    />
                  </label>
                  <label className="text-xs font-medium text-slate-600">
                    正常上界（{metricUnit(metric)}）
                    <Input
                      disabled={readOnly}
                      className="mt-2"
                      type="number"
                      min="0"
                      step="any"
                      value={draft.upperBound}
                      onChange={(event) =>
                        changeDraft(
                          metric.key,
                          'upperBound',
                          event.target.value,
                        )
                      }
                      placeholder="留空不检测偏高"
                    />
                  </label>
                </div>
                <div className="rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">
                  <p>{thresholdRule}</p>
                  <p className="mt-1">
                    最新实际值：
                    {actualValue(
                      metric,
                      product.latestMetricValues?.[metric.key],
                    )}
                  </p>
                </div>
                <p className="flex items-start gap-2 text-xs text-slate-500">
                  <Database className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    {metric.source}
                    {metric.formula ? ` · ${metric.formula}` : ''}
                  </span>
                </p>
              </CardContent>
            </Card>
          );
        })}
      </section>
    </div>
  );
};

export default MetricLibraryPage;
