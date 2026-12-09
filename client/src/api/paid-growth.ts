import type { BuyerChannelOption } from '@shared/buyer-channel-options';
import axios, { type AxiosRequestConfig } from 'axios';
import type { RoasReport } from '@shared/roas-report';
import type { CreativeAnalysisQuery } from '@shared/creative-analysis.interface';
import type {
  BiDay,
  BiPart,
  BiProduct,
  BiQuery,
} from '@shared/paid-growth.interface';
import type { AdjustmentDay, AdjustmentQuery } from '@shared/api.interface';
import type { MetricStandardProduct } from '@shared/metric-signals';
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
export const getBiStandards = async (): Promise<MetricStandardProduct[]> =>
  (
    await axios.get<MetricStandardProduct[]>(
      '/api/growth-decision/bi/standards',
    )
  ).data;
type PendingReport = { pendingReportId: string; progress: string };
async function readReport<T extends object>(
  request: AxiosRequestConfig,
  onProgress?: (message: string) => void,
): Promise<T> {
  let ticket = 'start';
  let retries = 0;
  while (true) {
    try {
      const { data } = await axios.request<T | PendingReport>({
        ...request,
        headers: { 'X-Report-Wait': ticket },
        timeout: 45000,
      });
      if (!('pendingReportId' in data)) return data;
      ticket = data.pendingReportId;
      retries = 0;
      onProgress?.(data.progress);
    } catch (error) {
      if (request.signal?.aborted || !axios.isAxiosError(error)) throw error;
      const transient =
        !error.response || [502, 503, 504].includes(error.response.status);
      if (!transient) throw error;
      // Only retry a known job. A lost poll must never start a second refresh.
      if (ticket === 'start' || retries >= 1)
        throw new Error('报表连接中断，请重新查询。已保存的日期可继续使用。');
      retries++;
      onProgress?.('连接中断，正在重新获取查询结果');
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

export const getBiChannelSpend = (
  date: string,
  appId: string,
  signal?: AbortSignal,
) =>
  readReport<BiPart>({
    url: '/api/growth-decision/bi/channel-spend',
    method: 'get',
    params: { date, appId },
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
  (await axios.get<BiProduct[]>('/api/growth-decision/bi/products/options'))
    .data;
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
