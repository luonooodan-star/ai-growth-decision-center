import axios from 'axios';
import { personalDataIdentity } from '@server/common/utils/personal-doris';
import { ReportWaitService } from '@server/modules/growth-decision/report-wait.service';
import {
  getBiDay,
  getBiChannelSpend,
  getRoasReport,
  ReportConnectionError,
} from '../../client/src/api/paid-growth';

const query = {
  date: '2026-11-21',
  level: 'creatives' as const,
  appId: '3',
  media: 'tiktok',
};

describe('slow interactive reports', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('resumes a bound poll after reload and drops expired tickets without replaying force', async () => {
    const id = 'aaaaaaaa-1111-4222-aaaa-123456789abc';
    const storage = {
      getItem: jest.fn(() =>
        JSON.stringify({ id, time: Date.now(), refresh: '1' }),
      ),
      removeItem: jest.fn(),
      setItem: jest.fn(),
    };
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: storage,
      configurable: true,
    });
    try {
      const seen: unknown[] = [];
      jest.spyOn(axios, 'request').mockImplementation(async (config) => {
        const ticket = config.headers?.['X-Report-Wait'];
        seen.push([ticket, config.params.refresh]);
        if (ticket === id)
          throw Object.assign(new axios.AxiosError('expired'), {
            response: { status: 404 },
          });
        return { data: { date: query.date } };
      });
      await getBiDay(query, undefined, undefined, 'scope');
      expect(seen).toEqual([
        [id, '1'],
        [expect.stringMatching(/^open:[0-9a-f]{32}$/), undefined],
      ]);
      expect(storage.removeItem).toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(globalThis, 'sessionStorage');
    }
  });

  it('completes after 200 seconds despite a dropped poll without restarting a refresh', async () => {
    const waits = new ReportWaitService();
    const result = { ...query, daily: { rows: [] } };
    const fetch = jest.fn(async (progress?: (message: string) => void) => {
      progress?.('正在读取消耗和安装');
      await new Promise((resolve) => setTimeout(resolve, 195000));
      progress?.('正在读取 D0 收入和事件');
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return result;
    });
    let dropped = false;
    const request = jest
      .spyOn(axios, 'request')
      .mockImplementation(async (config) => {
        const ticket = String(config.headers?.['X-Report-Wait']);
        const data = await waits.read(ticket, 'day', config.params, fetch);
        if (ticket !== 'prepare' && !dropped) {
          dropped = true;
          throw new axios.AxiosError('network error', 'ERR_NETWORK');
        }
        return { data };
      });
    const progress = jest.fn();
    const day = getBiDay({ ...query, refresh: '1' }, undefined, progress);
    await jest.advanceTimersByTimeAsync(201000);
    expect(await day).toEqual(result);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dropped).toBe(true);
    expect(request.mock.calls.length).toBeGreaterThan(20);
    expect(progress).toHaveBeenCalledWith('正在读取消耗和安装');
  });

  it('serves cached days in one request and recovers lost first deliveries without repeating a forced read', async () => {
    const waits = new ReportWaitService();
    const result = { daily: { state: 'fresh', rows: [{ spend: 42 }] } };
    const run = jest.fn(async () => result);
    const seen: string[] = [];
    jest.spyOn(axios, 'request').mockImplementation(async (config) => {
      const ticket = String(config.headers?.['X-Report-Wait']);
      seen.push(ticket);
      const data = await waits.read(ticket, 'day', config.params, run);
      if (seen.length === 2 || seen.length === 3)
        throw new axios.AxiosError('timeout', 'ECONNABORTED');
      return { data };
    });
    expect(await getBiDay(query)).toEqual(result);
    expect(seen).toHaveLength(1);
    const day = getBiDay({ ...query, refresh: '1' });
    await jest.advanceTimersByTimeAsync(4000);
    expect(await day).toEqual(result);
    expect(seen[1]).not.toBe(seen[0]);
    expect(seen.slice(1)).toEqual([seen[1], seen[1], seen[1]]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('binds a client start to its owner, revision and refresh policy and retains legacy reservations', async () => {
    const waits = new ReportWaitService();
    const run = jest.fn(async () => ({ rows: [] }));
    const id = 'open:' + 'a'.repeat(32);
    const read = (
      ticket: string,
      username = 'a',
      revision = '1',
      refresh = '1',
    ) =>
      personalDataIdentity.run({ username, revision }, () =>
        waits.read(ticket, 'day', { ...query, refresh }, run),
      );
    const reserved = await read('prepare');
    expect(await read('prepare')).toEqual(reserved);
    expect(run).not.toHaveBeenCalled();
    expect(await read(id)).toEqual({ rows: [] });
    await expect(read(id, 'b')).rejects.toThrow('授权');
    await expect(read(id, 'a', '2')).rejects.toThrow('授权');
    await expect(read(id, 'a', '1', '0')).rejects.toThrow('授权');
    expect(await read(id)).toEqual({ rows: [] });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('expires abandoned reservations without reading Doris, and binds the first poll to the original scope', async () => {
    const waits = new ReportWaitService();
    const run = jest.fn(async () => ({ rows: [] }));
    const read = (ticket: string, username: string) =>
      personalDataIdentity.run({ username, revision: 'v1' }, () =>
        waits.read(ticket, 'day', query, run),
      );
    const reservation = await read('prepare', 'a');
    if (!('pendingReportId' in reservation))
      throw new Error('expected reservation');
    await expect(read(reservation.pendingReportId, 'b')).rejects.toThrow(
      '授权',
    );
    await jest.advanceTimersByTimeAsync(91000);
    await expect(read(reservation.pendingReportId, 'a')).rejects.toThrow(
      '过期',
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('bounds reconnection attempts, identifies the failed stage and respects cancellation during backoff', async () => {
    const request = jest
      .spyOn(axios, 'request')
      .mockRejectedValue(new axios.AxiosError('timeout', 'ECONNABORTED'));
    const rejection = expect(getBiDay(query)).rejects.toThrow(
      /确认报表请求失败（请求超时）/,
    );
    await jest.advanceTimersByTimeAsync(50000);
    await rejection;
    expect(request).toHaveBeenCalledTimes(7);
    request.mockClear();
    const abort = new AbortController();
    const cancelled = getBiDay(query, abort.signal);
    await jest.advanceTimersByTimeAsync(10);
    abort.abort();
    await expect(cancelled).rejects.toBeInstanceOf(axios.CanceledError);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps one ticket across four dropped polls and requests a short heartbeat on reconnect', async () => {
    const waits = new ReportWaitService();
    const run = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 23000));
      return { date: query.date };
    });
    let attempts = 0;
    const tickets = new Set<string>();
    jest.spyOn(axios, 'request').mockImplementation(async (config) => {
      const ticket = String(config.headers?.['X-Report-Wait']);
      const reconnect = config.headers?.['X-Report-Reconnect'] === '1';
      const data = waits.read(ticket, 'day', config.params, run, reconnect);
      if (ticket !== 'prepare') {
        tickets.add(ticket);
        expect(reconnect).toBe(attempts > 0);
        if (++attempts <= 4)
          throw new axios.AxiosError('connection lost', 'ERR_NETWORK');
      }
      return { data: await data };
    });
    const day = getBiDay({ ...query, refresh: '1' });
    await jest.advanceTimersByTimeAsync(19500);
    expect(attempts).toBeGreaterThan(5);
    await jest.advanceTimersByTimeAsync(4000);
    expect(await day).toEqual({ date: query.date });
    expect([...tickets]).toEqual([
      expect.stringMatching(/^open:/),
      expect.stringMatching(/^[a-f0-9-]{36}$/),
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])(
    'checks service reachability (%s) without restarting a delayed request',
    async (ok) => {
      const get = jest.spyOn(axios, 'get').mockResolvedValue({ data: { ok } });
      const request = jest
        .spyOn(axios, 'request')
        .mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 12000));
          return { data: { date: query.date } };
        });
      const show = jest.fn();
      const day = getBiDay(query, undefined, show);
      await jest.advanceTimersByTimeAsync(5999);
      expect(get).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(6001);
      expect(get).toHaveBeenCalledWith(
        '/health/live',
        expect.objectContaining({ timeout: 3000 }),
      );
      expect(show).toHaveBeenLastCalledWith(
        expect.stringContaining(ok ? '决策中心可达' : '健康检查未收到正常响应'),
      );
      expect(await day).toEqual({ date: query.date });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves authorization errors and never retries an expired or mismatched ticket as a new query', async () => {
    const error = Object.assign(new axios.AxiosError('授权已变化'), {
      response: { status: 404 },
    });
    const requests = jest
      .spyOn(axios, 'request')
      .mockResolvedValueOnce({
        data: { pendingReportId: 'ticket', progress: '已连接' },
      })
      .mockRejectedValue(error);
    await expect(getBiDay(query)).rejects.toBe(error);
    expect(requests).toHaveBeenCalledTimes(2);
    expect(error).not.toBeInstanceOf(ReportConnectionError);
  });

  it('shares duplicate work, rejects mismatched queries and credentials, and expires completed tickets', async () => {
    const waits = new ReportWaitService();
    const run = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 12000));
      return { rows: [1] };
    });
    const read = (
      ticket: string,
      username = 'a',
      revision = 'v1',
      args = query,
    ) =>
      personalDataIdentity.run({ username, revision }, () =>
        waits.read(ticket, 'day', args, run),
      );
    const pair = Promise.all([read('start'), read('start')]);
    await jest.advanceTimersByTimeAsync(8000);
    const [first, second] = await pair;
    expect(first).toEqual(second);
    if (!('pendingReportId' in first))
      throw new Error('expected pending report');
    const id = first.pendingReportId;
    await expect(read(id, 'b')).rejects.toThrow('授权');
    await expect(read(id, 'a', 'v2')).rejects.toThrow('授权');
    await expect(
      read(id, 'a', 'v1', { ...query, appId: '12' }),
    ).rejects.toThrow('授权');
    await jest.advanceTimersByTimeAsync(4000);
    expect(await read(id)).toEqual({ rows: [1] });
    await jest.advanceTimersByTimeAsync(91000);
    await expect(read(id)).rejects.toThrow('过期');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps the channel and ROAS request scope and returns cached results immediately', async () => {
    const requests = jest
      .spyOn(axios, 'request')
      .mockResolvedValue({ data: { rows: [] } });
    const signal = new AbortController().signal;
    const body = {
      start: query.date,
      end: query.date,
      platform: 'ios' as const,
      refresh: true,
    };
    await getRoasReport(body, signal, jest.fn());
    await getBiChannelSpend(query.date, '3', signal);
    expect(requests.mock.calls[0][0]).toMatchObject({
      method: 'post',
      data: body,
      signal,
      headers: { 'X-Report-Wait': expect.stringMatching(/^open:/) },
    });
    expect(requests.mock.calls[1][0]).toMatchObject({
      method: 'get',
      params: { date: query.date, appId: '3' },
      signal,
    });
  });
});
