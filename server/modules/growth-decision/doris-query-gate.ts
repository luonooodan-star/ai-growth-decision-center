import {
  lostReportConnection,
  blockedReport,
  slowReport,
} from '@shared/report-failure';
import { AsyncLocalStorage } from 'node:async_hooks';
export const dorisWorkPriority = new AsyncLocalStorage<'background'>();
/** Two total permits; background work may use at most one, behind interactive work. */
export const queryHealth = {
  active: 0,
  waiting: 0,
  completed: 0,
  failed: 0,
  expired: 0,
  merged: 0,
  hits: 0,
  misses: 0,
  lastSuccess: 0,
  lastFailure: 0,
  paused: 0,
};
export class DorisQueryGate {
  private readonly recent = new Map<string, { at: number; status: string }>();
  lastRead(scope: string) {
    return this.recent.get(scope);
  }
  private record(scope: string, status: string) {
    this.recent.delete(scope);
    this.recent.set(scope, { at: Date.now(), status });
    if (this.recent.size > 128)
      this.recent.delete(this.recent.keys().next().value!);
  }
  private failures = new Map<string, { count: number; at: number }>();
  private check(scope: string, background: boolean) {
    const last = this.failures.get(scope);
    if (
      last &&
      last.count >= 3 &&
      Date.now() - last.at < (background ? 60000 : 15000)
    ) {
      queryHealth.paused++;
      throw new Error('Doris 连续连接失败，已暂停排队，请稍后补抓。');
    }
  }
  private active = 0;
  private backgroundActive = 0;
  private lastInteractiveAt = 0;
  private readonly waiting: Array<{
    scope: string;
    background: boolean;
    resolve: () => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private readonly lastTurn = new Map<string, number>();
  private turn = 0;
  constructor(
    private readonly maxWaiting = 128,
    private readonly waitMs = 60000,
  ) {}
  isInteractiveBusy() {
    return (
      this.active > this.backgroundActive ||
      this.waiting.some((item) => !item.background) ||
      Date.now() - this.lastInteractiveAt < 30000
    );
  }
  private dispatch() {
    while (this.active < 2 && this.waiting.length) {
      const interactive = this.waiting.filter((item) => !item.background);
      const eligible = interactive.length
        ? interactive
        : this.backgroundActive === 0
          ? this.waiting
          : [];
      // Pick the least recently served scope, FIFO within each scope.
      // Alternating only the last two busy users could starve a third user.
      const next = eligible.reduce(
        (best, item) =>
          (this.lastTurn.get(item.scope) ?? 0) <
          (this.lastTurn.get(best.scope) ?? 0)
            ? item
            : best,
        eligible[0],
      );
      if (!next) return;
      const item = this.waiting.splice(this.waiting.indexOf(next), 1)[0];
      clearTimeout(item.timer);
      this.lastTurn.delete(item.scope);
      this.lastTurn.set(item.scope, ++this.turn);
      if (this.lastTurn.size > this.maxWaiting + 2)
        this.lastTurn.delete(this.lastTurn.keys().next().value!);
      queryHealth.waiting--;
      this.active++;
      if (item.background) this.backgroundActive++;
      item.resolve();
    }
  }
  async run<T>(
    action: () => Promise<T>,
    scope = 'default',
    background = false,
  ): Promise<T> {
    if (!background) this.lastInteractiveAt = Date.now();
    this.check(scope, background);
    if (
      background &&
      this.waiting.filter((item) => item.background).length >=
        Math.min(16, Math.max(1, Math.floor(this.maxWaiting / 2)))
    )
      throw new Error('后台 Doris 队列繁忙，保留检查点等待下一轮');
    if (this.waiting.length >= this.maxWaiting)
      throw new Error('Doris 查询队列已满，请稍后重试；保留已有缓存');
    await new Promise<void>((resolve, reject) => {
      const entry = {
        scope,
        background,
        resolve,
        timer: setTimeout(() => {
          const index = this.waiting.indexOf(entry);
          if (index >= 0) {
            this.waiting.splice(index, 1);
            queryHealth.waiting--;
            queryHealth.expired++;
          }
          reject(new Error('Doris 查询排队超时，请稍后重试；保留已有缓存'));
        }, this.waitMs),
      };
      queryHealth.waiting++;
      this.waiting.push(entry);
      this.dispatch();
    });
    queryHealth.active++;
    try {
      this.check(scope, background);
      try {
        const value = await action();
        queryHealth.completed++;
        queryHealth.lastSuccess = Date.now();
        this.record(scope, '成功');
        this.failures.delete(scope);
        return value;
      } catch (e) {
        queryHealth.failed++;
        queryHealth.lastFailure = Date.now();
        const message = e instanceof Error ? e.message : '';
        const disconnected = lostReportConnection(message);
        const timedOut =
          !blockedReport.test(message) && slowReport.test(message);
        this.record(
          scope,
          disconnected
            ? '连接中断'
            : timedOut
              ? '超时或排队受限'
              : blockedReport.test(message)
                ? '权限或频率受限'
                : '查询失败',
        );
        if (disconnected || timedOut) {
          const now = Date.now(),
            last = this.failures.get(scope);
          this.failures.set(scope, {
            count: last && now - last.at < 120000 ? last.count + 1 : 1,
            at: now,
          });
          if (this.failures.size > 128)
            this.failures.delete(this.failures.keys().next().value!);
        }
        throw e;
      }
    } finally {
      queryHealth.active--;
      this.active--;
      if (background) this.backgroundActive--;
      else this.lastInteractiveAt = Date.now();
      this.dispatch();
    }
  }
}
