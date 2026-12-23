import { trackBalance, type BalancePoint } from '@shared/desk';
import { recordSpend, type SpendHistory } from '@shared/balance-risk';
import { scheduledBalanceMinute } from '@shared/balance-schedule';
import { systemCredential } from './meta-system';
import {
  Controller,
  Get,
  Header,
  Post,
  Logger,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FacebookBalanceRow } from '@shared/meta-adjustment';
import { centerIdentity } from '../../common/utils/center-identity';

import { MetaAdjustmentService } from './meta-adjustment.service';

type Snapshot = {
  history?: SpendHistory;
  slot: number;
  binding: string;
  rows: (FacebookBalanceRow & {
    trend?: BalancePoint[];
    averageSpend?: number;
  })[];
  updatedAt?: string;
  error?: string;
};
const folder = () => join(process.cwd(), 'runtime/facebook-balances');
function save(file: string, data: Snapshot) {
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

@Controller('api/center/facebook/balances')
export class FacebookBalanceController {
  private timer?: NodeJS.Timeout;
  private scanning = false;
  private pending = new Map<string, Promise<Snapshot>>();
  constructor(private readonly meta: MetaAdjustmentService) {}
  onModuleInit() {
    const tick = async () => {
      const slot = scheduledBalanceMinute();
      if (slot === null || this.scanning) return;
      this.scanning = true;
      try {
        if (existsSync(join(process.cwd(), 'runtime/meta-system-token')))
          await this.report(false, slot);
      } catch {
        Logger.warn(
          '系统用户 FB 余额刷新未完成，请检查 Token 和网络',
          'FacebookBalanceController',
        );
      } finally {
        this.scanning = false;
      }
    };
    void tick();
    this.timer = setInterval(() => void tick(), 15000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list() {
    return this.viewerReport(false);
  }
  @Get('snapshot')
  @Header('Cache-Control', 'private, no-store')
  snapshot() {
    return this.viewerReport(false, true);
  }
  @Post('refresh')
  @Header('Cache-Control', 'private, no-store')
  refresh() {
    return this.viewerReport(true);
  }

  private async viewerReport(force: boolean, cacheOnly = false) {
    if (!centerIdentity.getStore())
      throw new UnauthorizedException('请登录决策中心');
    const { rows, updatedAt, error } = await this.report(
      force,
      cacheOnly ? null : scheduledBalanceMinute(),
      cacheOnly,
    );
    return { rows, updatedAt, error };
  }
  private async report(
    force: boolean,
    slot = scheduledBalanceMinute(),
    cacheOnly = false,
  ) {
    const { revision: binding } = systemCredential();
    const file = join(folder(), 'system.json');
    const current = this.pending.get(binding);
    if (current && !cacheOnly) return current;
    let snapshot: Snapshot = { slot: -1, binding, rows: [] };
    if (existsSync(file)) {
      const prior: Snapshot = JSON.parse(readFileSync(file, 'utf8'));
      if (prior.binding === binding) snapshot = prior;
      else if (slot !== null && prior.slot === slot) {
        snapshot.slot = slot;
        snapshot.error = '系统用户 Token 已更新，请手动刷新余额';
      }
    }
    if (!force && (slot === null || snapshot.slot === slot)) return snapshot;
    if (slot !== null) snapshot.slot = slot;
    save(file, { ...snapshot, error: '刷新尚未完成，可手动重试' });
    const task = this.collect(binding, file, snapshot).finally(() =>
      this.pending.delete(binding),
    );
    this.pending.set(binding, task);
    return task;
  }
  private async collect(binding: string, file: string, snapshot: Snapshot) {
    const accounts = new Map<string, FacebookBalanceRow>();
    const cursors = new Set<string>();
    let ownerId: string | undefined;
    let after: string | undefined;
    try {
      do {
        const page = await this.meta.billingPage(after, ownerId, binding);
        if (!page.ownerId || (ownerId && ownerId !== page.ownerId))
          throw new Error('Meta 系统用户已变化');
        ownerId = page.ownerId;
        for (const row of page.rows) accounts.set(row.id, row);
        after = page.next || undefined;
        if (after && cursors.has(after))
          throw new Error('Meta 返回重复分页游标，账户清单未更新');
        if (after) cursors.add(after);
      } while (after);
      const history: SpendHistory = {};
      const now = Date.now();
      const trends = new Map(snapshot.rows.map((r) => [r.id, r]));
      const rows = [...accounts.values()].map((row) => {
        if (
          !row.amount_spent ||
          !Number.isSafeInteger(Number(row.amount_spent))
        )
          return row;
        const prior = snapshot.history?.[row.id];
        if (prior) history[row.id] = prior;
        const averageSpend = recordSpend(
          history,
          row.id,
          ownerId + ':' + row.currency,
          now,
          Number(row.amount_spent),
        );
        const old = trends.get(row.id);
        const cap = Number(row.spend_cap);
        const trend = trackBalance(
          old?.currency === row.currency ? old.trend : undefined,
          now,
          Number.isSafeInteger(cap) && cap > 0
            ? Math.max(0, cap - Number(row.amount_spent))
            : null,
        );
        return {
          ...row,
          ...(averageSpend ? { averageSpend } : {}),
          ...(trend.length ? { trend } : {}),
        };
      });
      snapshot = {
        ...snapshot,
        history,
        rows,
        updatedAt: new Date().toISOString(),
        error: undefined,
      };
    } catch (e) {
      snapshot = {
        ...snapshot,
        rows: [],
        updatedAt: undefined,
        error: e instanceof Error ? e.message : '读取 FB 账户失败',
      };
    }
    if (systemCredential().revision !== binding)
      throw new BadRequestException('Meta 系统用户已变更，请重新刷新');
    save(file, snapshot);
    return snapshot;
  }
}
