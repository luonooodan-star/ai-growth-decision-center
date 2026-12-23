import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { centerIdentity } from '../../common/utils/center-identity';
import { readCenterRole } from '../../common/utils/center-role';
import { personalScopeKey } from '../../common/utils/personal-doris';

type Work = {
  id: string;
  key: string;
  progress: string;
  lastRead: number;
  done: boolean;
  deferred: boolean;
  reservationTimer?: NodeJS.Timeout;
  result?: Promise<unknown>;
};

const waitMs = 8000;
const retentionMs = 90000;

@Injectable()
export class ReportWaitService {
  private readonly jobs = new Map<string, Work>();

  // Keep small idempotency records even when a completed payload is evicted.
  // A lost first response must never turn a forced read into two refreshes.
  private readonly starts = new Map<string, string>();

  // Same endpoint and authentication on each read. Existing callers without the
  // header still receive the original response in one request.
  async read<T>(
    ticket: string | undefined,
    kind: 'day' | 'campaign-history' | 'channel-spend' | 'roas',
    query: object,
    run: (progress?: (message: string) => void) => Promise<T>,
    reconnect = false,
  ) {
    if (!ticket) return run();
    const user = centerIdentity.getStore();
    const role = user ? await readCenterRole(user) : undefined;
    const key = JSON.stringify([user, role, personalScopeKey(), kind, query]);
    const preparing = ticket === 'prepare';
    const opening = /^open:[0-9a-f]{32}$/.test(ticket);
    const previous = opening ? this.starts.get(ticket) : undefined;
    const starting = preparing || ticket === 'start' || (opening && !previous);
    let job = starting
      ? [...this.jobs.values()].find((item) => item.key === key && !item.done)
      : this.jobs.get(previous ?? ticket);
    if (!starting && job?.key !== key)
      throw new NotFoundException('查询已过期或授权已变化，请重新查询');
    if (opening && !previous && this.starts.size >= 4096)
      throw new ServiceUnavailableException('报表查询繁忙，请稍后重试');
    if (!job) {
      if (this.jobs.size >= 64) {
        const finished = [...this.jobs.values()].find((item) => item.done);
        if (!finished)
          throw new ServiceUnavailableException('报表查询繁忙，请稍后重试');
        this.jobs.delete(finished.id);
      }
      const id = randomUUID();
      job = {
        id,
        key,
        progress: '已连接报表服务',
        lastRead: Date.now(),
        done: false,
        deferred: false,
      };
      this.jobs.set(id, job);
      if (preparing)
        job.reservationTimer = setTimeout(
          () => this.jobs.delete(id),
          retentionMs,
        ).unref();
    }
    const current = job;
    current.lastRead = Date.now();
    if (opening) {
      current.deferred = true;
      if (!previous) {
        this.starts.set(ticket, current.id);
        setTimeout(() => this.starts.delete(ticket), retentionMs).unref();
      }
    }
    // Reserving a ticket never launches Doris. Even a lost first response can
    // be retried safely. Only a bound poll (or a legacy start) begins work.
    if (preparing) {
      current.deferred = true;
      current.reservationTimer?.refresh();
      return { pendingReportId: current.id, progress: current.progress };
    }
    if (!current.result) {
      clearTimeout(current.reservationTimer);
      current.reservationTimer = undefined;
      current.result = Promise.resolve().then(() =>
        run((message) => {
          if (Date.now() - current.lastRead > retentionMs)
            throw new NotFoundException('已停止等待，请重新查询');
          current.progress = message;
        }),
      );
      const finish = () => {
        current.done = true;
        if (!current.deferred) {
          this.jobs.delete(current.id);
          return;
        }
        // Allow a lost poll response to be read again, without rerunning Doris.
        setTimeout(() => this.jobs.delete(current.id), retentionMs).unref();
      };
      current.result.then(finish, finish);
    }
    let timer: NodeJS.Timeout | undefined;
    const pending = new Promise<{ pendingReportId: string; progress: string }>(
      (resolve) => {
        timer = setTimeout(
          () => {
            current.deferred = true;
            resolve({
              pendingReportId: current.id,
              progress: current.progress,
            });
          },
          reconnect || opening ? 2500 : waitMs,
        );
      },
    );
    try {
      return await Promise.race([current.result as Promise<T>, pending]);
    } finally {
      clearTimeout(timer);
    }
  }
}
