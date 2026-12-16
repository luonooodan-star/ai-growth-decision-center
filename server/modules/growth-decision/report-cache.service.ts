import { isKeyBehavior, KEY_BEHAVIOR_EVENT_MAP } from '@shared/behavior-table';
import { dorisWorkPriority } from './doris-query-gate';
import { Injectable } from '@nestjs/common';
import { LocalDatabaseService } from '@server/database/local-database.service';
import { personalScopeKey } from '../../common/utils/personal-doris';
export type ReportTask = {
  kind: 'roas' | 'behavior';
  date: string;
  platform: 'android' | 'ios';
  hourly: boolean;
  event?: string;
  version?: number;
  attempt?: string;
  completedCycle?: string;
  error?: string;
};
// D14 revenue needs fourteen more days of backfill than D0 behavior.
export function calibrated(task: ReportTask) {
  if (task.error || !task.completedCycle) return false;
  const age =
    (Date.parse(task.completedCycle) - Date.parse(task.date)) / 86400000;
  return age >= (task.kind === 'roas' ? 16 : 2);
}

export function reportCycle(now = new Date()): string {
  const local = new Date(now.getTime() + 8 * 3600000);
  if (local.getUTCHours() < 10) local.setUTCDate(local.getUTCDate() - 1);
  return local.toISOString().slice(0, 10);
}
export interface ReportCacheEntry<T> {
  data: T;
  updatedAt: string;
}
@Injectable()
export class ReportCacheService {
  constructor(private readonly db: LocalDatabaseService) {}
  private registryKey() {
    return `${personalScopeKey()}:daily-report-registry:v1`;
  }
  private key(t: ReportTask) {
    return t.kind === 'behavior'
      ? `${personalScopeKey()}:daily-report-slice:v2:${JSON.stringify([t.kind, t.date, t.platform, t.hourly, t.event])}`
      : `${personalScopeKey()}:daily-report-slice:roas-v2:${JSON.stringify([t.kind, t.date, t.platform, t.hourly])}`;
  }
  tasks(): ReportTask[] {
    const raw = this.db.getBiCache(this.registryKey());
    if (!raw) return [];
    try {
      return (JSON.parse(raw).tasks || []).filter(
        (t: ReportTask) =>
          t.kind !== 'behavior' ||
          (t.version === 2 && (!t.hourly || isKeyBehavior(t.event))),
      );
    } catch {
      return [];
    }
  }
  private write(tasks: ReportTask[]) {
    const oldest = new Date(Date.now() - 89 * 86400000)
      .toISOString()
      .slice(0, 10);
    this.db.saveBiCache(
      this.registryKey(),
      JSON.stringify({
        tasks: tasks.filter((t) => t.date >= oldest),
        updatedAt: new Date().toISOString(),
      }),
    );
  }
  select(
    kind: ReportTask['kind'],
    start: string,
    end: string,
    platforms: ReportTask['platform'][],
  ) {
    const tasks = this.tasks();
    const retained = tasks.filter(
      (t) =>
        t.kind !== kind ||
        (t.date >= start && t.date <= end && platforms.includes(t.platform)),
    );
    if (retained.length !== tasks.length) this.write(retained);
  }
  isDue(t: ReportTask, cycle: string) {
    const key = this.key(t);
    const current = this.tasks().find((x) => this.key(x) === key);
    if (!current || current.attempt === cycle) return false;
    if (current.error) return true;
    // Older registries only recorded attempts. Recover the last successful
    // cycle from the actual snapshot before initiating any background work.
    if (!current.completedCycle) {
      current.completedCycle = this.savedCycle(current);
      if (current.completedCycle) this.mark(current, current.attempt || '');
    }
    return !calibrated(current);
  }
  private savedCycle(t: ReportTask) {
    const saved = this.read(t);
    return saved?.updatedAt && Number.isFinite(Date.parse(saved.updatedAt))
      ? reportCycle(new Date(saved.updatedAt))
      : undefined;
  }
  // Read the registry and daily payload once, including on first access after
  // a range change. Never retain either across requests or personal scopes.
  readTracked<T>(t: ReportTask, refresh = false) {
    const tasks = this.tasks();
    const key = this.key(t);
    const current = tasks.find((item) => this.key(item) === key);
    const entry = refresh && current ? undefined : this.read<T>(t);
    if (!current) {
      const completedCycle =
        entry?.updatedAt && Number.isFinite(Date.parse(entry.updatedAt))
          ? reportCycle(new Date(entry.updatedAt))
          : undefined;
      tasks.push({ ...t, completedCycle, attempt: reportCycle() });
      this.write(tasks);
    }
    return {
      entry: refresh ? undefined : entry,
      error: current?.error,
      attempt: current?.attempt,
    };
  }
  mark(t: ReportTask, attempt: string, error?: string) {
    const tasks = this.tasks();
    const index = tasks.findIndex((x) => this.key(x) === this.key(t));
    if (index >= 0)
      tasks[index] = {
        ...tasks[index],
        attempt,
        error,
        completedCycle: t.completedCycle ?? tasks[index].completedCycle,
      };
    else if (dorisWorkPriority.getStore() !== 'background')
      tasks.push({ ...t, attempt, error });
    this.write(tasks);
  }
  read<T>(t: ReportTask): ReportCacheEntry<T> | undefined {
    let raw = this.db.getBiCache(this.key(t));
    // A successful old daily snapshot can be projected without querying Doris.
    // Old all-event hourly tasks are intentionally never replayed.
    if (!raw && t.kind === 'behavior' && !t.hourly) {
      const legacy = this.db.getBiCache(
        `${personalScopeKey()}:daily-report-slice:v1:${JSON.stringify([t.kind, t.date, t.platform, false])}`,
      );
      if (legacy)
        try {
          const old = JSON.parse(legacy);
          if (
            Array.isArray(old.data?.rows) &&
            old.data.rows.every(
              (r: { behaviors?: unknown }) => !!r.behaviors,
            ) &&
            Object.values(KEY_BEHAVIOR_EVENT_MAP).every(
              (names) => names.length <= 1,
            )
          ) {
            old.data.rows = old.data.rows.map(
              (row: { behaviors: Record<string, unknown> }) => ({
                ...row,
                behaviors: Object.fromEntries(
                  Object.entries(KEY_BEHAVIOR_EVENT_MAP)
                    .filter(
                      ([, names]) =>
                        names.length === 1 &&
                        row.behaviors[names[0]] !== undefined,
                    )
                    .map(([id, names]) => [id, row.behaviors[names[0]]]),
                ),
              }),
            );
            raw = JSON.stringify(old);
            this.db.saveBiCache(this.key(t), raw);
          }
        } catch {
          /* An incompatible legacy snapshot requires a scoped first load. */
        }
    }
    if (!raw) return;
    try {
      const entry = JSON.parse(raw);
      if (entry.data !== undefined && entry.updatedAt) return entry;
    } catch {
      /* corrupt entries are a cache miss */
    }
  }
  save<T>(t: ReportTask, data: T) {
    this.db.saveBiCache(
      this.key(t),
      JSON.stringify({ data, updatedAt: new Date().toISOString() }),
    );
    this.mark({ ...t, completedCycle: reportCycle() }, reportCycle());
  }
}
