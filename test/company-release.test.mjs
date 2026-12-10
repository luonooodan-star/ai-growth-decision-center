import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  maintainDatabase,
  maintenanceDelay,
  oldBuildFiles,
  pruneOldBuilds,
} from '../scripts/company-mac/storage-maintenance.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  activateRelease,
  readRelease,
  writeRelease,
  releaseDirectory,
  verifyRelease,
} from '../scripts/company-mac/release-paths.mjs';
const id = '0123456789ab-1791800000000';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'growth-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = releaseDirectory(root, id);
  for (const [path, content] of Object.entries({
    'dist/server/standalone.js': '',
    'dist/client/index.html': '<script src="/assets/app.js"></script>',
    'dist/client/assets/app.js': '',
    'node_modules/@nestjs/core/package.json': '{}',
  })) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  writeFileSync(join(root, 'runtime/keep.sqlite'), 'untouched');
  return { root, directory };
}
test('rejects traversal or malformed release ids', () => {
  for (const id of ['../elsewhere', '/tmp', '', null])
    assert.throws(() => releaseDirectory('/tmp', id));
});
test('verifies assets before activation; preserves current pointer on invalid build', async (t) => {
  const { root, directory } = fixture(t);
  writeFileSync(
    join(directory, 'dist/client/index.html'),
    '<script src="/assets/missing.js"></script>',
  );
  let restarted = false;
  await assert.rejects(
    activateRelease(
      root,
      { id },
      {
        restart: async () => {
          restarted = true;
        },
        healthy: async () => true,
      },
    ),
  );
  assert.equal(readRelease(root), null);
  assert.equal(restarted, false);
});
test('successful activation requires new version readiness and preserves runtime', async (t) => {
  const { root, directory } = fixture(t);
  verifyRelease(directory);
  const seen = [];
  await activateRelease(
    root,
    { id },
    {
      restart: async () => seen.push('restart'),
      healthy: async (expected) => {
        seen.push(expected);
        return true;
      },
    },
  );
  assert.deepEqual(readRelease(root), { id });
  assert.deepEqual(seen, ['restart', id]);
  assert.equal(
    readFileSync(join(root, 'runtime/keep.sqlite'), 'utf8'),
    'untouched',
  );
});
test('module builds validate lazy routes as well as the initial script', (t) => {
  const { directory } = fixture(t);
  const client = join(directory, 'dist/client');
  writeFileSync(
    join(client, 'index.html'),
    '<script type="module" src="/assets/app.js"></script>',
  );
  mkdirSync(join(client, '.vite'));
  writeFileSync(
    join(client, '.vite/manifest.json'),
    JSON.stringify({
      'client/index.html': {
        file: 'assets/app.js',
        isEntry: true,
        dynamicImports: ['report'],
      },
      report: { file: 'assets/report.js' },
    }),
  );
  assert.throws(() => verifyRelease(directory), /report\.js/);
  writeFileSync(join(client, 'assets/report.js'), '');
  verifyRelease(directory);
});
test('failed readiness restores legacy pointer and restarts old server', async (t) => {
  const { root } = fixture(t);
  const seen = [];
  await assert.rejects(
    activateRelease(
      root,
      { id },
      {
        restart: async () => seen.push('restart'),
        healthy: async (expected) => {
          seen.push(expected);
          return expected === 'legacy';
        },
      },
    ),
    /已恢复旧版本/,
  );
  assert.equal(readRelease(root), null);
  assert.deepEqual(seen, ['restart', id, 'restart', 'legacy']);
});
test('failed restart rolls back an existing release pointer', async (t) => {
  const { root } = fixture(t);
  const old = { id: 'aaaaaaaaaaaa-1791700000000' };
  writeRelease(root, old);
  let restarts = 0;
  await assert.rejects(
    activateRelease(
      root,
      { id },
      {
        restart: async () => {
          if (++restarts === 1) throw new Error('launchctl failed');
        },
        healthy: async (expected) => expected === old.id,
      },
    ),
    /已恢复旧版本/,
  );
  assert.deepEqual(readRelease(root), old);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(root, 'runtime/previous-release.json'), 'utf8'),
    ),
    old,
  );
});

test('storage cleanup protects both pointers, recent builds, symlinks and files outside generated directories', (t) => {
  const { root } = fixture(t);
  const prev = 'aaaaaaaaaaaa-1791700000000';
  const old = 'bbbbbbbbbbbb-1791600000000';
  const now = 1792200000000;
  const recent = 'cccccccccccc-' + now;
  const runtime = join(root, 'runtime');
  const previous = join(runtime, 'previous-release.json');
  const keep = join(runtime, 'keep.sqlite');
  for (const releaseId of [id, prev, old, recent]) {
    const dir = releaseDirectory(root, releaseId);
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    writeFileSync(join(dir, 'source.tar'), 'archive');
  }
  const dir = releaseDirectory(root, old);
  symlinkSync(runtime, join(dir, 'dist'));
  writeRelease(root, { id });
  assert.deepEqual(oldBuildFiles(root, now), []);
  writeFileSync(previous, JSON.stringify({ id: prev }));
  assert.deepEqual(
    oldBuildFiles(root, now).sort(),
    ['node_modules', 'source.tar'].map((name) => join(dir, name)),
  );
  assert.equal(pruneOldBuilds(root, now), 2);
  assert.equal(pruneOldBuilds(root, now), 0);
  for (const releaseId of [id, prev, recent])
    assert.ok(
      existsSync(join(releaseDirectory(root, releaseId), 'node_modules')),
    );
  assert.ok(existsSync(join(dir, 'dist', 'keep.sqlite')));
  assert.equal(readFileSync(keep, 'utf8'), 'untouched');
  writeFileSync(previous, JSON.stringify({ id: '../invalid' }));
  assert.throws(() => oldBuildFiles(root, now), /标识/);
});

test('report is read-only, nightly pruning keeps recent caches, schedules, and business history; locked stores can retry', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'growth-storage-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'test.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE growth_bi_cache(cache_key TEXT PRIMARY KEY, payload TEXT);
      CREATE TABLE growth_fetch_checkpoint(checkpoint_key TEXT PRIMARY KEY, updated_at TEXT);
      CREATE TABLE growth_metric_snapshot(id TEXT);
      INSERT INTO growth_metric_snapshot VALUES ('saved');`);
    const cache = db.prepare('INSERT INTO growth_bi_cache VALUES (?,?)');
    const checkpoint = db.prepare(
      'INSERT INTO growth_fetch_checkpoint VALUES (?,?)',
    );
    const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
    for (const [key, days] of [
      ['u:bi_ads.daily', 91],
      ['u:daily-report-slice:v2:old', 91],
      ['u:daily-report-registry:v1', 100],
      ['u:bi_ads.recent', 89],
      ['u:creative-funnel:old', 91],
    ])
      cache.run(key, JSON.stringify({ updatedAt: ago(days) }));
    checkpoint.run('old', ago(3));
    checkpoint.run('recent', ago(1));
    assert.equal((await maintainDatabase(path, false)).rows, 4);
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM growth_bi_cache').get().n,
      5,
    );
    db.exec('BEGIN IMMEDIATE');
    await assert.rejects(maintainDatabase(path, true), /locked|busy/);
    db.exec('ROLLBACK');
    assert.equal((await maintainDatabase(path, true)).rows, 4);
    assert.equal((await maintainDatabase(path, true)).rows, 0);
    assert.deepEqual(
      db
        .prepare('SELECT cache_key FROM growth_bi_cache ORDER BY cache_key')
        .all()
        .map((r) => r.cache_key),
      ['u:bi_ads.recent', 'u:daily-report-registry:v1'],
    );
    assert.equal(
      db.prepare('SELECT checkpoint_key FROM growth_fetch_checkpoint').get()
        .checkpoint_key,
      'recent',
    );
    assert.equal(
      db.prepare('SELECT id FROM growth_metric_snapshot').get().id,
      'saved',
    );
  } finally {
    db.close();
  }
});

test('nightly maintenance uses the Shanghai calendar and catches up a missed run once', () => {
  const due = Date.parse('2026-12-09T19:30:00Z');
  const minute = 60000;
  assert.equal(maintenanceDelay(due - minute, 0, true), minute);
  assert.equal(
    maintenanceDelay(due + minute, due - 86400000, true),
    5 * minute,
  );
  assert.equal(maintenanceDelay(due + minute, due, true), 86400000 - minute);
  assert.equal(maintenanceDelay(due + minute, 0, false), 86400000 - minute);
});
