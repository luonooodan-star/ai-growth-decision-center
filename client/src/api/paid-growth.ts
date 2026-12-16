import type { BuyerChannelOption } from '@shared/buyer-channel-options';
import axios, { type AxiosRequestConfig } from 'axios';
import type { RoasReport } from '@shared/roas-report';
import type { CreativeAnalysisQuery } from '@shared/creative-analysis.interface';
import type {
  BiCampaignHistoryQuery,
  BiDay,
  BiPart,
  BiProduct,
  BiQuery,
} from '@shared/paid-growth.interface';
import type { AdjustmentDay, AdjustmentQuery } from '@shared/api.interface';
export const getAdjustmentDay = async (
  query: AdjustmentQuery,
  signal?: AbortSignal,
): Promise<AdjustmentDay> =>
  (
    await axios.get<AdjustmentDay>('/api/growth-decision/bi/adjustment-day', {
      params: query,
      signal,
      timeout: 420000,
    })
  ).data;
type PendingReport = { pendingReportId: string; progress: string };
export class ReportConnectionError extends Error {}

function waitForRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new axios.CanceledError('报表查询已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}

async function readReport<T extends object>(
  request: AxiosRequestConfig & { signal?: AbortSignal },
  onProgress?: (message: string) => void,
): Promise<T> {
  let ticket = 'prepare';
  const delays = [1000, 2500, 5000];
  let retryUntil = Date.now() + 75000;
  let retries = 0;
  while (true) {
    try {
      const { data } = await axios.request<T | PendingReport>({
        ...request,
        headers: { 'X-Report-Wait': ticket },
        timeout: Math.max(
          1,
          Math.min(
            ticket === 'prepare' ? 10000 : 45000,
            retryUntil - Date.now(),
          ),
        ),
      });
      if (!('pendingReportId' in data)) return data;
      ticket = data.pendingReportId;
      retries = 0;
      retryUntil = Date.now() + 75000;
      onProgress?.(data.progress);
    } catch (error) {
      if (
        request.signal?.aborted ||
        axios.isCancel(error) ||
        !axios.isAxiosError(error)
      )
        throw error;
      const status = error.response?.status;
      const transient = !status || [408, 502, 503, 504].includes(status);
      if (!transient) throw error;
      const delay = delays[retries];
      const reason = status
        ? `HTTP ${status}`
        : ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code || '')
          ? '请求超时'
          : '网络连接中断';
      if (delay === undefined || Date.now() + delay >= retryUntil) {
        const stage =
          ticket === 'prepare' ? '连接决策中心失败' : '读取报表结果失败';
        throw new ReportConnectionError(
          `${stage}（${reason}）。请检查到决策中心的连接后重试。`,
        );
      }
      retries++;
      onProgress?.(`${reason}，正在重连（${retries}/${delays.length}）`);
      await waitForRetry(delay, request.signal);
    }
  }
}
export const getBiDay = (
  query: BiQuery,
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
) =>
  readReport<BiDay>(
    {
      url: '/api/growth-decision/bi/day',
      method: 'get',
      params: query,
      signal,
    },
    onProgress,
  );

export const getBiCampaignHistory = (
  query: BiCampaignHistoryQuery,
  signal: AbortSignal,
  onProgress?: (message: string) => void,
) =>
  query.cacheOnly === '1'
    ? axios
        .get<
          BiDay[]
        >('/api/growth-decision/bi/campaign-history', { params: query, signal, timeout: 10000 })
        .then((response) => response.data)
    : readReport<BiDay[]>(
        {
          url: '/api/growth-decision/bi/campaign-history',
          method: 'get',
          params: query,
          signal,
        },
        onProgress,
      );

export const getBiChannelSpend = (
  date: string,
  appId: string,
  signal?: AbortSignal,
  force = false,
) =>
  readReport<BiPart>({
    url: '/api/growth-decision/bi/channel-spend',
    method: 'get',
    params: { date, appId, refresh: force ? '1' : undefined },
    signal,
  });

export const getRoasReport = (
  query: CreativeAnalysisQuery,
  signal: AbortSignal,
  onProgress: (message: string) => void,
) =>
  readReport<RoasReport>(
    {
      url: '/api/growth-decision/roas-report',
      method: 'post',
      data: query,
      signal,
    },
    onProgress,
  );
export const getBiProducts = async (): Promise<BiProduct[]> =>
  (
    await axios.get<BiProduct[]>('/api/growth-decision/bi/products', {
      timeout: 120000,
    })
  ).data;
export const getBiProductOptions = async (): Promise<BiProduct[]> =>
  (
    await axios.get<BiProduct[]>('/api/growth-decision/bi/products/options', {
      timeout: 8000,
    })
  ).data;
export const syncBiProducts = async (): Promise<BiProduct[]> =>
  (
    await axios.post<BiProduct[]>(
      '/api/growth-decision/bi/products/sync',
      {},
      { timeout: 120000 },
    )
  ).data;

export const getRoasBuyerChannels = async (): Promise<BuyerChannelOption[]> =>
  (
    await axios.get<BuyerChannelOption[]>(
      '/api/growth-decision/roas-report/channels',
      { timeout: 10000 },
    )
  ).data;

// Owned by the signed-in workspace. Coalesce overlapping page loads only within
// that scope. Failed requests never become cached results.
export function createCatalogReader<T>(fetchRows: () => Promise<T[]>) {
  let pending: Promise<T[]> | undefined;
  let saved: T[] | undefined;
  let expires = 0;
  return {
    read(force = false) {
      if (pending) return pending;
      if (!force && saved && Date.now() < expires)
        return Promise.resolve(saved);
      const request = fetchRows()
        .then((rows) => {
          if (pending === request) {
            saved = rows;
            expires = Date.now() + 60000;
          }
          return rows;
        })
        .finally(() => {
          if (pending === request) pending = undefined;
        });
      pending = request;
      return request;
    },
    invalidate() {
      pending = undefined;
      saved = undefined;
    },
  };
}
