import axios from 'axios';
import type { MetricStandardProduct } from '@shared/metric-signals';

export type StandardsSnapshot = {
  standards: MetricStandardProduct[];
  updatedAt?: number;
  warning?: string;
};

function temporary(error: unknown) {
  if (axios.isCancel(error)) return false;
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    if (status)
      return (
        [408, 502, 503, 504].includes(status) ||
        (status === 500 &&
          /timeout|超时/i.test(
            String(
              error.response?.data?.message ||
                error.response?.data?.error?.message,
            ),
          ))
      );
    if (['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'].includes(error.code || ''))
      return true;
  }
  return (
    error instanceof Error && /timeout|timed out|超时/i.test(error.message)
  );
}

async function fetchStandards(signal: AbortSignal) {
  const request = async () => {
    const { data } = await axios.get<MetricStandardProduct[]>(
      '/api/growth-decision/bi/standards',
      { signal, timeout: 15000 },
    );
    if (!Array.isArray(data)) throw new Error('指标标准返回格式异常');
    return data;
  };
  try {
    return await request();
  } catch (error) {
    if (signal.aborted || !temporary(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (signal.aborted) throw error;
    return request();
  }
}

// One instance per mounted page, never persisted or shared between sessions.
export function createBiStandardsReader() {
  let current: StandardsSnapshot = { standards: [] };
  let pending: Promise<StandardsSnapshot | undefined> | undefined;
  let controller: AbortController | undefined;
  function read(force = false): Promise<StandardsSnapshot | undefined> {
    if (pending) return pending;
    if (
      !force &&
      !current.warning &&
      current.updatedAt !== undefined &&
      Date.now() - current.updatedAt < 30000
    )
      return Promise.resolve(current);
    const abort = new AbortController();
    controller = abort;
    pending = fetchStandards(abort.signal)
      .then(
        (standards) => {
          if (abort.signal.aborted) return;
          current = { standards, updatedAt: Date.now() };
          return current;
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          const transient = temporary(error);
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
          current = { ...current, warning: reason + '，' + fallback };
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
  return {
    read,
    cancel() {
      controller?.abort();
      controller = undefined;
      pending = undefined;
    },
  };
}
