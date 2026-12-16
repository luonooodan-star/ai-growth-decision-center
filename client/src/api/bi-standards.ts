import axios from 'axios';
import type { MetricStandardProduct } from '@shared/metric-signals';

export type StandardsSnapshot = {
  standards: MetricStandardProduct[];
  updatedAt?: number;
  warning?: string;
};

export function temporaryReadError(error: unknown) {
  if (axios.isCancel(error)) return false;
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    if (status) return [408, 500, 502, 503, 504].includes(status);
    if (['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'].includes(error.code || ''))
      return true;
  }
  return (
    error instanceof Error && /timeout|timed out|超时/i.test(error.message)
  );
}

export async function fetchMetricCatalog<T extends MetricStandardProduct>(
  path: string,
  signal: AbortSignal,
): Promise<T[]> {
  const { data } = await axios.get<T[]>(path, { signal, timeout: 4000 });
  if (
    !Array.isArray(data) ||
    !data.every(
      (product) =>
        product &&
        typeof product.channel === 'string' &&
        Array.isArray(product.metrics) &&
        product.metrics.every(
          (metric) => metric && typeof metric.key === 'string',
        ),
    )
  )
    throw new Error('指标标准返回格式异常');
  return data;
}

export const standardsInterval = 5 * 60000;

// One in-memory snapshot per authenticated workspace, shared across report pages.
export function createBiStandardsReader(saved?: StandardsSnapshot) {
  let nextRead = 0;
  let current: StandardsSnapshot = saved ?? { standards: [] };
  let pending: Promise<StandardsSnapshot | undefined> | undefined;
  let controller: AbortController | undefined;
  function read(force = false): Promise<StandardsSnapshot | undefined> {
    if (pending) return pending;
    if (!force && Date.now() < nextRead) return Promise.resolve(current);
    const abort = new AbortController();
    controller = abort;
    pending = fetchMetricCatalog<MetricStandardProduct>(
      '/api/growth-decision/bi/standards',
      abort.signal,
    )
      .then(
        (standards) => {
          if (abort.signal.aborted) return;
          nextRead = Date.now() + standardsInterval;
          current = { standards, updatedAt: Date.now() };
          return current;
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          nextRead = Date.now() + standardsInterval;
          const transient = temporaryReadError(error);
          const denied =
            axios.isAxiosError(error) &&
            [401, 403, 409].includes(error.response?.status ?? 0);
          const reason = transient
            ? '指标标准暂时无法更新'
            : denied
              ? '当前登录或权限状态无法读取指标标准'
              : '指标标准读取失败';
          if (!transient) current = { standards: [] };
          const fallback =
            current.updatedAt !== undefined && current.standards.length
              ? '达标判断沿用上次成功读取的标准。'
              : '暂不判断是否达标，投放数据仍可查看。';
          current = {
            ...current,
            warning: reason + '，' + fallback,
          };
          return current;
        },
      )
      .finally(() => {
        if (controller === abort) {
          controller = undefined;
          pending = undefined;
        }
      });
    return pending;
  }
  function cancel() {
    controller?.abort();
    controller = undefined;
    pending = undefined;
  }
  return {
    read,
    cancel,
    replace(products: MetricStandardProduct[]) {
      cancel();
      nextRead = Date.now() + standardsInterval;
      current = {
        standards: products.map(
          ({ id, name, channel, dorisAppId, metrics }) => ({
            id,
            name,
            channel,
            dorisAppId,
            metrics,
          }),
        ),
        updatedAt: Date.now(),
      };
      return current;
    },
    clear() {
      cancel();
      nextRead = 0;
      current = { standards: [] };
      return current;
    },
  };
}
