import { execFileSync, spawn } from 'node:child_process';
import {
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { releaseDirectory } from './release-paths.mjs';

const day = 86400000;
const stat = (file) => lstatSync(file, { throwIfNoEntry: false });
const buildFiles = ['node_modules', 'dist', 'source.tar'];
const mib = (bytes) => (bytes / 1048576).toFixed(1) + ' MiB';

// Called for deletion only by the deployer, under deploy.lock, after readiness succeeds.
export function oldBuildFiles(root, now = Date.now()) {
  const runtime = join(root, 'runtime');
  const releases = join(runtime, 'releases');
  if (!stat(runtime)?.isDirectory() || !stat(releases)?.isDirectory())
    return [];
  const protectedIds = new Set();
  for (const name of ['active-release', 'previous-release']) {
    const file = join(runtime, name + '.json');
    if (!stat(file)?.isFile()) return [];
    const pointer = JSON.parse(readFileSync(file, 'utf8'));
    if (pointer === null && name === 'previous-release') continue;
    if (!pointer) return [];
    releaseDirectory(root, pointer.id);
    protectedIds.add(pointer.id);
  }
  const files = [];
  for (const entry of readdirSync(releases, { withFileTypes: true })) {
    const id = entry.name;
    if (
      !entry.isDirectory() ||
      protectedIds.has(id) ||
      !/^[a-f0-9]{12}-\d{13}$/.test(id)
    )
      continue;
    if (Number(id.slice(13)) > now - 2 * day) continue;
    const dir = releaseDirectory(root, id);
    // A source archive or lockfile identifies a directory made by this build pipeline.
    if (
      !stat(join(dir, 'package-lock.json'))?.isFile() &&
      !stat(join(dir, 'source.tar'))?.isFile()
    )
      continue;
    for (const name of buildFiles) {
      const path = join(dir, name);
      const info = stat(path);
      if (name === 'source.tar' ? info?.isFile() : info?.isDirectory())
        files.push(path);
    }
  }
  return files;
}

export function pruneOldBuilds(root, now = Date.now()) {
  const files = oldBuildFiles(root, now);
  for (const file of files) rmSync(file, { recursive: true, force: false });
  return files.length;
}

const cacheTables = [
  [
    'growth_bi_cache',
    "julianday(json_extract(payload, '$.updatedAt')) < julianday('now', '-90 days') AND (instr(cache_key, 'bi_ads.') > 0 OR instr(cache_key, ':creative-funnel:') > 0 OR instr(cache_key, ':daily-report-slice:') > 0 OR instr(cache_key, ':intraday:v1:') > 0 OR instr(cache_key, ':desk:v1:') > 0)",
  ],
  [
    'growth_fetch_checkpoint',
    "updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 days')",
  ],
];

export async function maintainDatabase(path, apply) {
  const db = new DatabaseSync(path, { readOnly: !apply });
  let rows = 0;
  try {
    db.exec('PRAGMA busy_timeout=0');
    for (const [table, expired] of cacheTables) {
      if (
        !db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(table)
      )
        continue;
      if (!apply) {
        rows += Number(
          db
            .prepare(`SELECT count(*) AS n FROM ${table} WHERE ${expired}`)
            .get().n,
        );
        continue;
      }
      // Separate, bounded commits release the writer lock between batches.
      const prune = db.prepare(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${expired} LIMIT 16)`,
      );
      for (let batch = 0; batch < 64; batch++) {
        const n = Number(prune.run().changes);
        rows += n;
        if (n < 16) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const free = Number(
      db.prepare('PRAGMA freelist_count').get().freelist_count,
    );
    const size = Number(db.prepare('PRAGMA page_size').get().page_size);
    return { rows, reusable: free * size };
  } finally {
    db.close();
  }
}

export async function storageMaintenance(root, apply) {
  const runtime = join(root, 'runtime');
  if (!stat(runtime)?.isDirectory())
    throw new Error('runtime 目录不存在或为符号链接');
  if (!apply) {
    const releases = join(runtime, 'releases');
    if (stat(releases)?.isDirectory())
      console.log(
        '发布目录总占用：' +
          execFileSync('du', ['-sh', releases], { encoding: 'utf8' })
            .trim()
            .split(/\s+/)[0],
      );
    const files = oldBuildFiles(root);
    let kib = 0;
    for (const file of files) {
      kib += Number(
        execFileSync('du', ['-sk', file], { encoding: 'utf8' }).split(/\s+/)[0],
      );
    }
    console.log(
      `下次成功部署预计可清理 ${files.length} 项旧构建文件，占用 ${mib(kib * 1024)}。`,
    );
    for (const name of ['service.log', 'service-error.log']) {
      const info = stat(
        join(homedir(), 'Library/Logs/ai-growth-decision-center', name),
      );
      if (info?.isFile()) console.log(name + '：' + mib(info.size));
    }
  }
  let failed = 0;
  for (const entry of readdirSync(runtime, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !/^ai-growth\.sqlite(?:\.personal-[a-f0-9]{64})?$/.test(entry.name)
    )
      continue;
    const path = join(runtime, entry.name);
    try {
      const { rows, reusable } = await maintainDatabase(path, apply);
      const wal = stat(path + '-wal')?.size || 0;
      console.log(
        `${entry.name} · ${apply ? '已清理' : '待清理'} ${rows} 条 · 主库 ${mib(stat(path).size)} · 库内可复用 ${mib(reusable)} · WAL ${mib(wal)}`,
      );
    } catch (error) {
      failed++;
      console.warn(`${entry.name} 本轮未完成：${error.message}`);
    }
  }
  return failed;
}

// Schedule in Shanghai time regardless of the Mac's timezone. Run SQLite maintenance
// outside the web server so scanning an inactive personal store cannot block requests.
export function maintenanceDelay(now, lastAttempt, startup) {
  const shanghai = new Date(now + 8 * 3600000);
  const today = shanghai.setUTCHours(3, 30, 0, 0) - 8 * 3600000;
  const nextDue = now < today ? today : today + day;
  const delay = nextDue - now;
  if (startup && lastAttempt < nextDue - day) return Math.min(delay, 5 * 60000);
  return delay;
}

export function scheduleMaintenance(root, first = true) {
  const lastAttempt = first
    ? stat(join(root, 'runtime', 'storage-maintenance.stamp'))?.mtimeMs || 0
    : 0;
  const delay = maintenanceDelay(Date.now(), lastAttempt, first);
  const timer = setTimeout(() => {
    const child = spawn(
      '/usr/bin/nice',
      [
        '-n',
        '10',
        process.execPath,
        join(root, 'scripts/company-mac/storage-maintenance.mjs'),
        '--scheduled',
      ],
      {
        cwd: root,
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { PATH: process.env.PATH },
      },
    );
    child.on('error', (error) =>
      console.warn('存储维护启动失败：' + error.message),
    );
    child.once('close', () => scheduleMaintenance(root, false));
  }, delay);
  timer.unref();
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (
    args.length > 1 ||
    (args.length && !['--report', '--daily', '--scheduled'].includes(args[0]))
  )
    throw new Error('参数支持 --report（查看占用）或 --daily（清理过期缓存）');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  if (args[0] === '--scheduled') {
    const runtime = join(root, 'runtime');
    if (!stat(runtime)?.isDirectory()) throw new Error('runtime 目录不可用');
    const file = join(runtime, 'storage-maintenance.stamp');
    const temp = file + '.' + process.pid + '.tmp';
    writeFileSync(temp, new Date().toISOString(), { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  }
  process.exitCode = (await storageMaintenance(
    root,
    ['--daily', '--scheduled'].includes(args[0]),
  ))
    ? 1
    : 0;
}
