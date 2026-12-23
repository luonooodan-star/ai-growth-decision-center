import { BadRequestException } from '@nestjs/common';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createMetaDisplayReader,
  metaFailure,
  readAdjustmentSnapshot,
  adjustmentBudgetUnits,
  adjustmentSnapshotMatches,
  validateAdjustmentChange,
  type MetaAdjustmentChange,
  type MetaGraphCall,
  type MetaAdjustmentTarget,
} from '@shared/meta-adjustment';

const display = createMetaDisplayReader();
const missing = () =>
  new BadRequestException({
    diagnostic: 'TOKEN_REQUIRED',
    message: '请在公司 Mac 配置 Meta 系统用户 Token（文件权限 0600）',
  });
export function systemCredential() {
  const path = join(process.cwd(), 'runtime/meta-system-token');
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 16384 || info.mode & 0o077)
      throw missing();
    const token = readFileSync(path, 'utf8').trim();
    if (!/^[A-Za-z0-9._~+\/=-]{16,16384}$/.test(token)) throw missing();
    return {
      token,
      revision: createHash('sha256').update(token).digest('hex'),
    };
  } catch {
    throw missing();
  }
}

export async function systemGraph<T>(
  work: (graph: MetaGraphCall, ownerId: string) => Promise<T>,
  options: {
    display?: boolean;
    ownerId?: string;
    revision?: string;
    apply?: boolean;
  } = {},
): Promise<T> {
  const credential = systemCredential();
  const changed = () =>
    new BadRequestException('系统用户 Token 已变更，请重新读取或预检');
  if (options.revision && credential.revision !== options.revision)
    throw changed();
  const signal = AbortSignal.timeout(45000);
  const direct: MetaGraphCall = async (path, params, post = false) => {
    if (
      !/^(?:me(?:\/adaccounts)?|act_\d+|\d+(?:\/ads)?)$/.test(path) ||
      (post && (!options.apply || !/^\d+$/.test(path)))
    )
      throw new BadRequestException('Meta 请求目标无效');
    if (post && credential.revision !== systemCredential().revision)
      throw changed();
    const url = new URL('https://graph.facebook.com/v26.0/' + path);
    if (!post) url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, {
      method: post ? 'POST' : 'GET',
      signal,
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + credential.token },
      body: post ? new URLSearchParams(params) : undefined,
    });
    const payload = await response.json();
    if (!response.ok || payload?.error) {
      const code = Number(payload?.error?.code),
        sub = Number(payload?.error?.error_subcode);
      throw new Error(
        (code ? '#' + code + (sub ? '/' + sub : '') + ' ' : '') +
          'Meta API HTTP ' +
          response.status,
      );
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw Error('Meta 返回格式错误');
    return payload;
  };
  const call: MetaGraphCall = options.display
    ? (path, params) => display.read(credential.revision, direct, path, params)
    : direct;
  if (options.apply) display.clear();
  try {
    const owner = String((await call('me', { fields: 'id' })).id || '');
    if (!/^\d+$/.test(owner) || (options.ownerId && owner !== options.ownerId))
      throw changed();
    const result = await work(call, owner);
    if (!options.apply && credential.revision !== systemCredential().revision)
      throw changed();
    return result;
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    const failure = metaFailure(e);
    const message =
      failure.category === 'unknown' &&
      e instanceof Error &&
      /^[\u4e00-\u9fff]/.test(e.message)
        ? e.message
        : failure.message;
    throw new BadRequestException({
      diagnostic: 'META_' + failure.category.toUpperCase(),
      message: message + (failure.code ? ' · Meta #' + failure.code : ''),
      metaFailure: failure,
    });
  } finally {
    if (options.apply) display.clear();
  }
}

export async function resolveAds(
  target: MetaAdjustmentTarget,
  call: MetaGraphCall,
) {
  await readAdjustmentSnapshot(
    { ...target, id: target.adsetId || '', level: 'adset' },
    call,
  );
  const snapshots = [];
  let after = '';
  for (let page = 0; page < 100; page++) {
    const data = await call(target.adsetId + '/ads', {
      fields: 'id,creative{id}',
      limit: '100',
      ...(after ? { after } : {}),
    });
    for (const ad of data.data as { id: string; creative?: { id: string } }[]) {
      if (ad.id === target.id || ad.creative?.id === target.id)
        snapshots.push(
          await readAdjustmentSnapshot(
            { ...target, id: ad.id, level: 'ad' },
            call,
          ),
        );
    }
    const paging = data.paging as
      | { next?: string; cursors?: { after?: string } }
      | undefined;
    if (!paging?.next) return snapshots;
    if (!paging.cursors?.after || paging.cursors.after === after) break;
    after = paging.cursors.after;
  }
  throw new BadRequestException('广告映射分页不完整，已阻止操作');
}

export async function applyChange(
  change: MetaAdjustmentChange,
  call: MetaGraphCall,
) {
  validateAdjustmentChange(change);
  const before = await readAdjustmentSnapshot(change.before, call);
  if (
    !adjustmentSnapshotMatches(before, change.before) ||
    !['ACTIVE', 'PAUSED'].includes(before.status)
  )
    throw new BadRequestException('当前状态或预算已变化，请重新预检');
  const params: Record<string, string> = {};
  if (change.status) params.status = change.status;
  if (change.dailyBudget !== undefined) {
    if (!before.budgetEditable)
      throw new BadRequestException(
        before.budgetReason || '此层级不能修改预算',
      );
    params.daily_budget = adjustmentBudgetUnits(change.dailyBudget);
  }
  try {
    const result = await call(before.id, params, true);
    if (result.success !== true) throw Error();
    const after = await readAdjustmentSnapshot(before, call);
    if (
      (params.status && after.status !== params.status) ||
      (params.daily_budget && after.dailyBudget !== params.daily_budget)
    )
      throw Error();
    return after;
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException({
      message: 'Meta 提交或回读未确认，请人工核对，勿重复提交',
      uncertain: true,
    });
  }
}
