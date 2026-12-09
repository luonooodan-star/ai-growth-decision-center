import axios from 'axios';
import { personalDataIdentity } from '@server/common/utils/personal-doris';
import { ReportWaitService } from '@server/modules/growth-decision/report-wait.service';
import {
  getBiDay,
  getBiChannelSpend,
  getRoasReport,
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
        if (ticket !== 'start' && !dropped) {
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
      headers: { 'X-Report-Wait': 'start' },
    });
    expect(requests.mock.calls[1][0]).toMatchObject({
      method: 'get',
      params: { date: query.date, appId: '3' },
      signal,
    });
  });
});
