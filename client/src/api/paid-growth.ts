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

// getRandomValues also works on the company LAN over HTTP. The server binds
// the nonce to the authenticated scope and exact query, including refresh.
function openReport() {
  if (!globalThis.crypto?.getRandomValues) return 'prepare';
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return (
    'open:' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  );
}

// One lightweight probe only for an unusually slow first response. Never
// make the query wait for the probe or overwrite the next poll's progress.
function watchFirstResponse(
  signal: AbortSignal | undefined,
  show: (message: string) => void,
) {
  const abort = new AbortController();
  const timer = setTimeout(async () => {
    if (signal?.aborted || abort.signal.aborted) return;
    show('等待报表响应，正在检查决策中心');
    const reachable = await axios
      .get('/health/live', { timeout: 3000, signal: abort.signal })
      .then(
        ({ data }) => data?.ok === true,
        () => false,
      );
    if (!signal?.aborted && !abort.signal.aborted)
      show(
        reachable
          ? '决策中心可达，仍在等待报表响应'
          : '决策中心健康检查未收到正常响应，正在等待原请求',
      );
  }, 6000);
  return () => {
    clearTimeout(timer);
    abort.abort();
  };
}

async function readReport<T extends object>(
  request: AxiosRequestConfig & { signal?: AbortSignal },
  onProgress?: (message: string) => void,
  resumeKey?: string,
): Promise<T> {
  // Only restore the exact report within the same authenticated tab. Keep
  // tickets out of localStorage and never persist results, headers or credentials.
  let ticket = openReport();
  const original = { params: request.params, data: request.data };
  let restored = false;
  const fingerprint = JSON.stringify(
    [request.url, request.params, request.data],
    (k, v) => (k === 'refresh' || k === 'retryParts' ? undefined : v),
  );
  const key = resumeKey ? 'ticket:' + resumeKey + ':' + fingerprint : '';
  if (key)
    try {
      const old = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (
        old &&
        Date.now() - old.time < 85000 &&
        /^[a-f0-9-]{36}$/.test(old.id)
      ) {
        ticket = old.id;
        restored = true;
        if (request.params)
          request.params = {
            ...request.params,
            refresh: old.refresh,
            retryParts: old.retryParts,
          };
        if (request.data)
          request.data = { ...request.data, refresh: old.refresh };
      }
    } catch {
      /* storage may be disabled */
    }
  const remember = (id?: string) => {
    if (!key) return;
    try {
      if (id)
        sessionStorage.setItem(
          key,
          JSON.stringify({
            id,
            time: Date.now(),
            refresh: request.params?.refresh ?? request.data?.refresh,
            retryParts: request.params?.retryParts,
          }),
        );
      else sessionStorage.removeItem(key);
    } catch {
      /* optional */
    }
  };
  const reservationDelays = [1000, 2500, 5000];
  const resumeDelays = [...reservationDelays, 8000, 12000, 16000];
  let shortPoll = false;
  let retryUntil = Date.now() + 75000;
  let retries = 0;
  while (true) {
    if (retries && Date.now() >= retryUntil)
      throw new ReportConnectionError('报表重连已超时，请重新查询。');
    const stopWatch =
      onProgress && !retries && ticket.startsWith('open:')
        ? watchFirstResponse(request.signal, onProgress)
        : undefined;
    try {
      const { data } = await axios.request<T | PendingReport>({
        ...request,
        headers: {
          'X-Report-Wait': ticket,
          ...(shortPoll ? { 'X-Report-Reconnect': '1' } : {}),
        },
        timeout: Math.max(
          1,
          Math.min(
            ticket === 'prepare' ? 10000 : shortPoll ? 15000 : 30000,
            retryUntil - Date.now(),
          ),
        ),
      });
      if (!('pendingReportId' in data)) {
        remember();
        return data;
      }
      restored = false;
      ticket = data.pendingReportId;
      remember(ticket);
      retries = 0;
      retryUntil = Date.now() + 75000;
      onProgress?.(data.progress);
    } catch (error) {
      stopWatch?.();
      if (request.signal?.aborted || axios.isCancel(error)) remember();
      if (
        request.signal?.aborted ||
        axios.isCancel(error) ||
        !axios.isAxiosError(error)
      )
        throw error;
      const status = error.response?.status;
      if (restored && status === 404) {
        // The server evicted this ticket. Resume using the caller's original cache policy.
        remember();
        restored = false;
        ticket = openReport();
        Object.assign(request, original);
        continue;
      }
      const transient = !status || [408, 502, 503, 504].includes(status);
      if (!transient) {
        remember();
        throw error;
      }
      // Keep the original ticket through short network outages. On reconnect
      // ask for shorter heartbeats, without starting another Doris read.
      if (ticket !== 'prepare') shortPoll = true;
      const delays = ticket === 'prepare' ? reservationDelays : resumeDelays;
      const delay = delays[retries];
      const reason = status
        ? `HTTP ${status}`
        : ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code || '')
          ? '请求超时'
          : '网络连接中断';
      if (delay === undefined || Date.now() + delay >= retryUntil) {
        const stage =
          ticket === 'prepare'
            ? '连接决策中心失败'
            : ticket.startsWith('open:')
              ? '确认报表请求失败'
              : '读取报表结果失败';
        throw new ReportConnectionError(
          `${stage}（${reason}）。请检查到决策中心的连接后重试。`,
        );
      }
      retries++;
      const action = ticket.startsWith('open:')
        ? '正在确认查询是否已接收'
        : ticket === 'prepare'
          ? '正在连接决策中心'
          : '正在接续原报表';
      onProgress?.(`${reason}，${action}（${retries}/${delays.length}）`);
      await waitForRetry(delay, request.signal);
    } finally {
      stopWatch?.();
    }
  }
}
export const getBiDay = (
  query: BiQuery,
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
  resumeKey?: string,
) =>
  readReport<BiDay>(
    {
      url: '/api/growth-decision/bi/day',
      method: 'get',
      params: query,
      signal,
    },
    onProgress,
    resumeKey,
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
  resumeKey?: string,
) =>
  readReport<RoasReport>(
    {
      url: '/api/growth-decision/roas-report',
      method: 'post',
      data: query,
      signal,
    },
    onProgress,
    resumeKey,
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
