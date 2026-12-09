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
  result: Promise<unknown>;
};

const waitMs = 8000;
const retentionMs = 90000;

@Injectable()
export class ReportWaitService {
  private readonly jobs = new Map<string, Work>();

  // Same endpoint and authentication on each read. Existing callers without the
  // header still receive the original response in one request.
  async read<T>(
    ticket: string | undefined,
    kind: 'day' | 'channel-spend' | 'roas',
    query: object,
    run: (progress?: (message: string) => void) => Promise<T>,
  ) {
    if (!ticket) return run();
    const user = centerIdentity.getStore();
    const role = user ? await readCenterRole(user) : undefined;
    const key = JSON.stringify([user, role, personalScopeKey(), kind, query]);
    const starting = ticket === 'start';
    let job = starting
      ? [...this.jobs.values()].find((item) => item.key === key && !item.done)
      : this.jobs.get(ticket);
    if (!starting && job?.key !== key)
      throw new NotFoundException('查询已过期或授权已变化，请重新查询');
    if (!job) {
      if (this.jobs.size >= 64) {
        const finished = [...this.jobs.values()].find((item) => item.done);
        if (!finished)
          throw new ServiceUnavailableException('报表查询繁忙，请稍后重试');
        this.jobs.delete(finished.id);
      }
      const id = randomUUID();
      const work: Work = {
        id,
        key,
        progress: '正在读取数据',
        lastRead: Date.now(),
        done: false,
        deferred: false,
        result: Promise.resolve().then(() =>
          run((message) => {
            if (Date.now() - work.lastRead > retentionMs)
              throw new NotFoundException('已停止等待，请重新查询');
            work.progress = message;
          }),
        ),
      };
      const finish = () => {
        work.done = true;
        if (!work.deferred) {
          this.jobs.delete(id);
          return;
        }
        // Allow a lost poll response to be read again, without rerunning Doris.
        setTimeout(() => this.jobs.delete(id), retentionMs).unref();
      };
      work.result.then(finish, finish);
      this.jobs.set(id, work);
      job = work;
    }
    const current = job;
    current.lastRead = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const pending = new Promise<{ pendingReportId: string; progress: string }>(
      (resolve) => {
        timer = setTimeout(() => {
          current.deferred = true;
          resolve({
            pendingReportId: current.id,
            progress: current.progress,
          });
        }, waitMs);
      },
    );
    try {
      return await Promise.race([current.result as Promise<T>, pending]);
    } finally {
      clearTimeout(timer);
    }
  }
}
