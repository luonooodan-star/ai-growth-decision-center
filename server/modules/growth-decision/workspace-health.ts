import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat, statfs } from 'node:fs/promises';
import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { centerIdentity } from '../../common/utils/center-identity';
import { readCenterRole } from '../../common/utils/center-role';
import { queryHealth } from './doris-query-gate';

async function admin() {
  if (
    centerIdentity.getStore() !== 'growth' ||
    (await readCenterRole('growth')) !== 'operator'
  )
    throw new ForbiddenException();
}
export async function health() {
  await admin();
  const disk = await statfs('.');
  const last = await stat('runtime/storage-maintenance.stamp').catch(
    () => undefined,
  );
  return {
    ...queryHealth,
    free: disk.bavail * disk.bsize,
    lastMaintenance: last?.mtimeMs,
    uptime: Math.round(process.uptime()),
  };
}
let running = false;
export async function maintenance(mode: string) {
  await admin();
  if (mode !== 'preview' && mode !== 'daily') throw new ForbiddenException();
  if (running) throw new ServiceUnavailableException('已有维护任务运行中');
  running = true;
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        'scripts/company-mac/storage-maintenance.mjs',
        mode === 'daily' ? '--daily' : '--report',
      ],
      { timeout: 90000 },
    );
    return {
      report: stdout.replace(/personal-[a-f0-9]{64}/g, '个人库').slice(0, 8000),
    };
  } catch {
    throw new ServiceUnavailableException(
      '未能完成维护，请检查服务日志或稍后重试',
    );
  } finally {
    running = false;
  }
}
