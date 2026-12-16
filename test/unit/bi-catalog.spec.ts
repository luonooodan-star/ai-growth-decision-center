import { createCatalogReader } from '../../client/src/api/paid-growth';

describe('workspace catalog', () => {
  it('shares concurrent reads and expires after one minute, with explicit bypass', async () => {
    jest.useFakeTimers();
    try {
      const fetchRows = jest.fn(async () => [1]);
      const reader = createCatalogReader(fetchRows);
      await Promise.all([reader.read(), reader.read()]);
      await reader.read();
      expect(fetchRows).toHaveBeenCalledTimes(1);
      await reader.read(true);
      jest.advanceTimersByTime(60001);
      await reader.read();
      await createCatalogReader(fetchRows).read();
      expect(fetchRows).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });
  it('does not retain failures or overwrite a sync with an old response', async () => {
    let finish!: (value: number[]) => void;
    const fetchRows = jest
      .fn(async () => [2])
      .mockRejectedValueOnce(new Error('timeout'))
      .mockImplementationOnce(
        () =>
          new Promise<number[]>((resolve) => {
            finish = resolve;
          }),
      );
    const reader = createCatalogReader(fetchRows);
    await expect(reader.read()).rejects.toThrow('timeout');
    const slow = reader.read();
    reader.invalidate();
    await reader.read();
    finish([1]);
    await slow;
    expect(await reader.read()).toEqual([2]);
    expect(fetchRows).toHaveBeenCalledTimes(3);
  });
});
