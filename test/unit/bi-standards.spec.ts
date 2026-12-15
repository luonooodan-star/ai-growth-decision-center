import axios from 'axios';
import { createBiStandardsReader } from '../../client/src/api/bi-standards';

const data = [
  { id: 'p', name: 'Mellow', channel: 'tiktok', dorisAppId: 3, metrics: [] },
];
const timeout = new axios.AxiosError('timeout exceeded', 'ECONNABORTED');
const failure = (status: number) =>
  Object.assign(new axios.AxiosError('http error'), { response: { status } });

describe('BI metric standards', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('pages share one request and suppress repeated calls for five minutes after timeout', async () => {
    const get = jest
      .spyOn(axios, 'get')
      .mockRejectedValueOnce(timeout)
      .mockResolvedValue({ data });
    const reader = createBiStandardsReader();
    const initial = reader.read();
    expect(reader.read()).toBe(initial);
    const failed = await initial;
    expect(failed?.warning).toContain('暂不判断');
    expect(get).toHaveBeenCalledWith(
      '/api/growth-decision/bi/standards',
      expect.objectContaining({ timeout: 4000 }),
    );
    await jest.advanceTimersByTimeAsync(299999);
    expect(await reader.read()).toBe(failed);
    expect(get).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect((await reader.read())?.standards).toEqual(data);
    expect(get).toHaveBeenCalledTimes(2);
    await reader.read();
    expect(get).toHaveBeenCalledTimes(2);
  });

  test('failed refresh marks older standards until recovery without clearing the report', async () => {
    const get = jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({ data })
      .mockRejectedValue(failure(504));
    const reader = createBiStandardsReader();
    const original = await reader.read();
    const next = reader.read(true);
    await jest.advanceTimersByTimeAsync(1000);
    expect(await next).toEqual({
      ...original,
      warning: expect.stringContaining('上次成功'),
    });
    expect(get).toHaveBeenCalledTimes(2);
    get.mockResolvedValueOnce({ data: [] });
    const recovered = await reader.read(true);
    expect(recovered?.standards).toEqual([]);
    expect(recovered?.warning).toBeUndefined();
  });

  test('first read timeout leaves standards unknown, without leaking another page’s values', async () => {
    const get = jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({ data })
      .mockRejectedValue(new Error('timeout exceeded'));
    await createBiStandardsReader().read();
    const first = createBiStandardsReader().read();
    await jest.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({
      standards: [],
      warning: expect.stringContaining('暂不判断'),
    });
    expect(get).toHaveBeenCalledTimes(2);
  });

  test.each([401, 403, 409])(
    'HTTP %i clears old values immediately with no retry',
    async (status) => {
      const get = jest
        .spyOn(axios, 'get')
        .mockResolvedValueOnce({ data })
        .mockRejectedValue(failure(status));
      const reader = createBiStandardsReader();
      await reader.read();
      expect(await reader.read(true)).toMatchObject({
        standards: [],
        warning: expect.stringContaining('权限'),
      });
      expect(get).toHaveBeenCalledTimes(2);
    },
  );

  test('saving new standards invalidates a delayed background response without a reread', async () => {
    let finish!: (response: { data: typeof data }) => void;
    const get = jest.spyOn(axios, 'get').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const reader = createBiStandardsReader();
    const previous = reader.read();
    const next = reader.replace([{ ...data[0], name: 'edited' }]);
    finish({ data });
    expect(await previous).toBeUndefined();
    expect(await reader.read()).toBe(next);
    expect(next.standards[0].name).toBe('edited');
    expect(get).toHaveBeenCalledTimes(1);
  });
});
