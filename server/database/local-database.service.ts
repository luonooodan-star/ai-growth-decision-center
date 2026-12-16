import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import {
  personalDataIdentity,
  personalScopeKey,
} from '../common/utils/personal-doris';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BiCacheStore } from './bi-cache-store';
import type { BiPart } from '@shared/paid-growth.interface';
import type {
  MetricLibraryProduct,
  MetricStandardProduct,
} from '@shared/metric-signals';
import type { OperationObservation } from '@shared/meta-operations';
import { adjustmentOperations } from '../modules/growth-decision/adjustment-operations';

import type {
  MetaAdjustmentJob,
  CampaignDailySnapshot,
  GrowthDecisionCase,
  GrowthDecisionActivity,
  GrowthDataSnapshot,
  GrowthFetchRun,
  GrowthFetchCheckpoint,
  GrowthHistoryResetResult,
  GrowthJudgment,
  GrowthMavisJob,
  GrowthMetricDefinition,
  GrowthMonitoringSnapshot,
  GrowthProduct,
  MetaOperation,
  MetaAdEntity,
  OperationDecisionEvidence,
  WeeklySkillReport,
  SavedCampaignRecommendation,
} from '@shared/api.interface';

type DecisionRecord = GrowthDecisionCase | GrowthJudgment;

interface DecisionActivityInput {
  caseId: string;
  action: string;
  actor: string;
  detail: string;
  metadata: Record<string, string>;
}

const WINGSLITE_PRODUCT_ID = '579150cc-4ebe-4f27-891d-2dbc375d7889';

const DEFAULT_GROWTH_METRICS: GrowthMetricDefinition[] = [
  {
    key: 'cpi',
    label: 'CPI',
    unit: 'usd',
    direction: 'lower',
    availability: 'direct',
    source: 'bi_ads.ads_paid_acquisition_daily.cpi',
    description: '每个 Adjust 安装对应的广告消耗。',
  },
  {
    key: 'cpa',
    label: 'CPA',
    unit: 'usd',
    direction: 'lower',
    availability: 'pending',
    source: '待产品侧转化事件口径确认',
    description:
      '每个目标转化对应的广告消耗；当前 Doris 权限未提供目标转化指标。',
  },
  {
    key: 'd0_roas',
    label: 'D0 ROAS',
    unit: 'percent',
    direction: 'higher',
    availability: 'direct',
    source: 'bi_ads.ads_paid_acquisition_cohort_metric.d0_roas',
    description: '成熟 cohort 的首日广告支出回报。',
  },
  {
    key: 'ecpm',
    label: 'ECPM',
    unit: 'usd',
    direction: 'lower',
    availability: 'derived',
    source: 'bi_ads.ads_paid_acquisition_daily',
    formula: 'spend / impressions × 1000',
    description: '每千次广告展示对应的消耗。',
  },
  {
    key: 'retention_d1',
    label: '次留',
    unit: 'percent',
    direction: 'higher',
    availability: 'pending',
    source: '待产品后台次日留存数据集接入',
    description: '安装用户次日留存率。',
  },
  {
    key: 'ipu',
    label: 'IPU',
    unit: 'number',
    direction: 'higher',
    availability: 'pending',
    source: '待产品负责人确认业务定义与数据字段',
    description: '保留产品原始 IPU 口径，不在未确认前推导。',
  },
  {
    key: 'arpu',
    label: 'ARPU',
    unit: 'usd',
    direction: 'higher',
    availability: 'derived',
    source: 'bi_ads.ads_paid_acquisition_daily',
    formula: 'adjust_revenue / adjust_installs',
    description: '每个 Adjust 安装用户对应的收入。',
  },
];

@Injectable()
export class LocalDatabaseService implements OnModuleDestroy {
  private readonly systemDatabase: DatabaseSync;
  private readonly personalDatabases = new Map<string, DatabaseSync>();
  private readonly biCaches = new WeakMap<DatabaseSync, BiCacheStore>();
  private readonly databasePath: string;
  private get database(): DatabaseSync {
    if (!personalDataIdentity.getStore()) return this.systemDatabase;
    const scope = personalScopeKey();
    const known = this.personalDatabases.get(scope);
    if (known) return known;
    if (this.personalDatabases.size >= 64)
      throw new Error('个人数据空间连接达到上限，请重启服务释放旧空间');
    const file = `${this.databasePath}.personal-${createHash('sha256').update(scope).digest('hex')}`;
    const db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.personalDatabases.set(scope, db);
    try {
      db.exec(
        'PRAGMA busy_timeout = 500; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;',
      );
      this.initializeSchema();
      // No legacy products, account IDs, snapshots or samples are copied.
      for (const job of this.listAdjustmentJobs())
        if (job.state === 'running') {
          job.state = 'interrupted';
          for (const item of job.items)
            if (item.state === 'running' || item.state === 'pending') {
              item.error = '服务重启中断任务，请只读核对 Meta；禁止直接重试';
              item.state = item.state === 'running' ? 'uncertain' : 'failed';
            }
          this.saveAdjustmentJob(job);
        }
      for (const run of this.listFetchRuns())
        if (run.status === 'running')
          this.saveFetchRun({
            ...run,
            status: 'partial',
            message: '服务重启中断抓取，请补齐本人的数据',
          });
      return db;
    } catch (error) {
      this.personalDatabases.delete(scope);
      db.close();
      throw error;
    }
  }

  constructor() {
    const databasePath: string = resolve(
      process.env.GROWTH_DATABASE_PATH || 'runtime/ai-growth.sqlite',
    );
    this.databasePath = databasePath;
    mkdirSync(dirname(databasePath), { recursive: true });
    this.systemDatabase = new DatabaseSync(databasePath);
    personalDataIdentity.exit(() => {
      this.systemDatabase.exec(
        'PRAGMA busy_timeout = 500; PRAGMA journal_mode = WAL;',
      );
      this.systemDatabase.exec('PRAGMA foreign_keys = ON;');
      this.initializeSchema();
      this.seedWingslite();
    });
  }

  onModuleDestroy(): void {
    this.systemDatabase.close();
    for (const db of this.personalDatabases.values()) db.close();
    this.personalDatabases.clear();
  }

  saveAdjustmentJob(job: MetaAdjustmentJob): void {
    this.database
      .prepare(
        'INSERT INTO growth_adjustment_job (id, payload) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
      )
      .run(job.id, JSON.stringify(job));
    for (const op of adjustmentOperations([job])) {
      if (!op.campaignId) continue;
      this.saveOperationObservation({
        id: `${op.id}:adjustment`,
        operationId: op.id,
        productId: op.productId,
        accountId: op.accountId,
        campaignId: op.campaignId,
        objectId: op.objectId,
        observedAt: op.occurredAt,
        kind: 'adjustment',
        snapshot: op.capturedEvidence?.baseline,
        note:
          op.capturedEvidence?.note ||
          '操作时缺少 Doris 快照；不以事后数据倒填。',
      });
    }
  }

  saveOperationObservation(point: OperationObservation): void {
    this.database
      .prepare(
        'INSERT OR IGNORE INTO growth_operation_observation (id, account_id, campaign_id, observed_at, payload) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        point.id,
        point.accountId,
        point.campaignId,
        point.observedAt,
        JSON.stringify(point),
      );
  }
  listOperationObservations(
    accountId: string,
    campaignId: string,
  ): OperationObservation[] {
    return this.database
      .prepare(
        'SELECT payload FROM growth_operation_observation WHERE account_id = ? AND campaign_id = ? ORDER BY observed_at DESC LIMIT 2001',
      )
      .all(accountId, campaignId)
      .map((row) => this.parsePayload<OperationObservation>(row.payload));
  }

  hasOperationObservation(id: string): boolean {
    return !!this.database
      .prepare('SELECT 1 FROM growth_operation_observation WHERE id = ?')
      .get(id);
  }

  listAdjustmentJobs(): MetaAdjustmentJob[] {
    return this.database
      .prepare('SELECT payload FROM growth_adjustment_job ORDER BY rowid DESC')
      .all()
      .map((row) => this.parsePayload<MetaAdjustmentJob>(row.payload));
  }

  saveMetaOperation(item: MetaOperation): boolean {
    const result = this.database
      .prepare(
        'INSERT OR IGNORE INTO growth_meta_operation (id, occurred_at, payload) VALUES (?, ?, ?)',
      )
      .run(item.id, item.occurredAt, JSON.stringify(item));
    return result.changes === 1;
  }

  listMetaOperations(): MetaOperation[] {
    return this.database
      .prepare(
        'SELECT payload FROM growth_meta_operation ORDER BY occurred_at DESC, id',
      )
      .all()
      .map((row) => this.parsePayload<MetaOperation>(row.payload));
  }

  saveMetaEntity(item: MetaAdEntity): void {
    const row = this.database
      .prepare(
        'SELECT payload FROM growth_meta_entity WHERE account_id = ? AND id = ?',
      )
      .get(item.accountId, item.id);
    const previous = row
      ? this.parsePayload<MetaAdEntity>(row.payload)
      : undefined;
    if (previous && Date.parse(previous.fetchedAt) > Date.parse(item.fetchedAt))
      return;
    // A partial attributes response must not erase fields fetched in a previous batch.
    const merged = {
      ...previous,
      ...Object.fromEntries(
        Object.entries(item).filter(([, v]) => v !== undefined),
      ),
    } as MetaAdEntity;
    if (item.conversionEventStatus === 'not_configured')
      delete merged.conversionEvent;
    this.database
      .prepare(
        `INSERT INTO growth_meta_entity (account_id, id, fetched_at, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, id) DO UPDATE SET fetched_at = excluded.fetched_at, payload = excluded.payload
      WHERE excluded.fetched_at >= growth_meta_entity.fetched_at`,
      )
      .run(item.accountId, item.id, item.fetchedAt, JSON.stringify(merged));
  }

  listMetaEntities(): MetaAdEntity[] {
    return this.database
      .prepare('SELECT payload FROM growth_meta_entity')
      .all()
      .map((row) => this.parsePayload<MetaAdEntity>(row.payload));
  }

  // Filters are required to run the report even if metric definitions are unavailable.
  checkReportStorage() {
    this.database.prepare('SELECT 1 FROM growth_bi_cache LIMIT 1').get();
    return { ok: true };
  }
  listBiProducts() {
    const products = new Map<string, Omit<MetricStandardProduct, 'metrics'>>();
    const databases = new Set([this.systemDatabase, this.database]);
    for (const db of databases) {
      const rows = db
        .prepare(
          `
        SELECT id, name, json_extract(payload, '$.channel') AS channel,
          json_extract(payload, '$.dorisAppId') AS app_id
        FROM growth_product WHERE json_valid(payload) ORDER BY updated_at DESC
      `,
        )
        .all();
      for (const row of rows) {
        const id = String(row.id);
        if (products.has(id) || typeof row.channel !== 'string') continue;
        products.set(id, {
          id,
          name: String(row.name),
          channel: row.channel,
          dorisAppId: row.app_id == null ? undefined : Number(row.app_id),
        });
      }
    }
    return [...products.values()];
  }

  /** Read the BI catalog without hydrating accounts, knowledge or campaign
   * rules, or inserting shared products into the user's database on a GET. */
  listMetricStandards(): MetricStandardProduct[] {
    const catalog = new Map<string, MetricStandardProduct>();
    const read = (db: DatabaseSync) => {
      const rows = db
        .prepare(
          `
        SELECT id, name, json_extract(payload, '$.channel', '$.dorisAppId', '$.metrics') AS fields
        FROM growth_product ORDER BY updated_at DESC
      `,
        )
        .all();
      for (const row of rows) {
        const id = String(row.id);
        // Shared standards take precedence over older personal copies.
        if (catalog.has(id)) continue;
        const [channel, appId, metrics] = this.parsePayload<
          [string, number | null, GrowthMetricDefinition[] | null]
        >(row.fields);
        catalog.set(id, {
          id,
          name: String(row.name),
          channel,
          dorisAppId: appId ?? undefined,
          metrics: this.normalizeMetrics(metrics || []),
        });
      }
    };
    read(this.systemDatabase);
    if (personalDataIdentity.getStore()) read(this.database);
    return [...catalog.values()];
  }

  listMetricLibrary(): MetricLibraryProduct[] {
    const values = new Map(
      this.database
        .prepare(
          "SELECT id, json_extract(payload, '$.latestMetricValues') AS actuals FROM growth_product",
        )
        .all()
        .map(
          (row) =>
            [
              String(row.id),
              row.actuals
                ? this.parsePayload<GrowthProduct['latestMetricValues']>(
                    row.actuals,
                  )
                : undefined,
            ] as const,
        ),
    );
    return this.listMetricStandards().map((product) => ({
      ...product,
      latestMetricValues: values.get(product.id),
    }));
  }

  listProducts(): GrowthProduct[] {
    const rows: Record<string, unknown>[] = this.systemDatabase
      .prepare('SELECT payload FROM growth_product ORDER BY updated_at DESC')
      .all();
    const products = rows.map((row) =>
      this.parsePayload<GrowthProduct>(row.payload),
    );
    if (!personalDataIdentity.getStore())
      return products.map((product) => this.normalizeProduct(product));

    // Each personal row is read and decoded once. Keep legacy personal products
    // reachable while taking shared standards from the shared catalog.
    const ownProducts = new Map<string, GrowthProduct>();
    const sharedIds = new Set(products.map((product) => product.id));
    for (const row of this.database
      .prepare('SELECT payload FROM growth_product')
      .all()) {
      const own = this.parsePayload<GrowthProduct>(row.payload);
      ownProducts.set(own.id, own);
      if (!sharedIds.has(own.id)) products.push(own);
    }
    return products.map((product) =>
      this.withPersonalProductData(product, ownProducts.get(product.id)),
    );
  }

  private withPersonalProductData(
    product: GrowthProduct,
    own?: GrowthProduct,
  ): GrowthProduct {
    const visible = this.normalizeProduct({
      ...product,
      accountId: own?.accountId,
      accountIds: own?.accountIds || [],
      adAccounts: own?.adAccounts,
      accountSyncAt: own?.accountSyncAt,
      lastSyncAt: own?.lastSyncAt,
      latestMetricValues: own?.latestMetricValues,
    });
    if (!own) {
      // Personal records retain their product foreign key, without copying shared
      // account lists or observations into this user's data space.
      this.database
        .prepare(
          'INSERT OR IGNORE INTO growth_product (id, name, updated_at, payload) VALUES (?, ?, ?, ?)',
        )
        .run(
          visible.id,
          visible.name,
          new Date().toISOString(),
          JSON.stringify(visible),
        );
    }
    return visible;
  }

  getOperationEvidence(id: string): OperationDecisionEvidence | undefined {
    const row = this.database
      .prepare('SELECT payload FROM growth_operation_evidence WHERE id = ?')
      .get(id);
    return row
      ? this.parsePayload<OperationDecisionEvidence>(row.payload)
      : undefined;
  }
  saveCampaignRecommendation(item: SavedCampaignRecommendation): void {
    this.database
      .prepare(
        'INSERT OR IGNORE INTO growth_campaign_recommendation (id, payload) VALUES (?, ?)',
      )
      .run(item.id, JSON.stringify(item));
  }
  listCampaignRecommendations(): SavedCampaignRecommendation[] {
    return this.database
      .prepare('SELECT payload FROM growth_campaign_recommendation')
      .all()
      .map((r) => this.parsePayload<SavedCampaignRecommendation>(r.payload));
  }
  saveOperationEvidence(item: OperationDecisionEvidence): void {
    this.database
      .prepare(
        'INSERT INTO growth_operation_evidence (id, payload) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
      )
      .run(item.operationId, JSON.stringify(item));
  }
  listSkillReports(): WeeklySkillReport[] {
    const reports = this.systemDatabase
      .prepare('SELECT payload FROM growth_skill_report ORDER BY id DESC')
      .all()
      .map((r) => this.parsePayload<WeeklySkillReport>(r.payload));
    if (personalDataIdentity.getStore()) {
      for (const row of this.database
        .prepare('SELECT payload FROM growth_skill_report ORDER BY id DESC')
        .all()) {
        const report = this.parsePayload<WeeklySkillReport>(row.payload);
        if (!reports.some((r) => r.id === report.id)) reports.push(report);
      }
    }
    return reports;
  }
  hasSkillReport(id: string): boolean {
    const sql = 'SELECT 1 FROM growth_skill_report WHERE id = ?';
    return (
      !!this.systemDatabase.prepare(sql).get(id) ||
      (!!personalDataIdentity.getStore() &&
        !!this.database.prepare(sql).get(id))
    );
  }
  saveSkillReport(report: WeeklySkillReport): void {
    this.systemDatabase
      .prepare(
        'INSERT INTO growth_skill_report (id, payload) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
      )
      .run(report.id, JSON.stringify(report));
  }

  private get biCache(): BiCacheStore {
    const db = this.database;
    let store = this.biCaches.get(db);
    if (!store) {
      store = new BiCacheStore(db, personalScopeKey());
      this.biCaches.set(db, store);
    }
    return store;
  }

  getBiCache(key: string): string | undefined {
    return this.biCache.read(key);
  }

  saveBiCache(key: string, payload: string, part?: BiPart): void {
    this.biCache.save(key, payload, part);
  }

  getBuyerChannelOptions() {
    return this.biCache.buyerChannels();
  }

  getProduct(id: string): GrowthProduct | undefined {
    const lookup = 'SELECT payload FROM growth_product WHERE id = ?';
    const shared = this.systemDatabase.prepare(lookup).get(id);
    const product = shared
      ? this.parsePayload<GrowthProduct>(shared.payload)
      : undefined;
    if (!personalDataIdentity.getStore())
      return product && this.normalizeProduct(product);
    const row = this.database.prepare(lookup).get(id);
    const own = row ? this.parsePayload<GrowthProduct>(row.payload) : undefined;
    const visible = product || own;
    return visible && this.withPersonalProductData(visible, own);
  }

  saveProduct(product: GrowthProduct): void {
    const updatedAt: string = new Date().toISOString();
    if (personalDataIdentity.getStore()) {
      // Public catalog, standards and approved knowledge are shared; account lists,
      // source observations and fetch timestamps must stay in the user's database.
      const prior = this.systemDatabase
        .prepare('SELECT payload FROM growth_product WHERE id = ?')
        .get(product.id);
      const old = prior
        ? this.parsePayload<GrowthProduct>(prior.payload)
        : undefined;
      const shared = {
        ...product,
        accountId: old?.accountId,
        accountIds: old?.accountIds || [],
        adAccounts: old?.adAccounts,
        accountSyncAt: old?.accountSyncAt,
        lastSyncAt: old?.lastSyncAt,
        latestMetricValues: old?.latestMetricValues,
      };
      this.systemDatabase
        .prepare(
          'INSERT INTO growth_product (id, name, updated_at, payload) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at, payload=excluded.payload',
        )
        .run(product.id, product.name, updatedAt, JSON.stringify(shared));
    }
    this.database
      .prepare(
        `
        INSERT INTO growth_product (id, name, updated_at, payload)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          updated_at = excluded.updated_at,
          payload = excluded.payload
      `,
      )
      .run(product.id, product.name, updatedAt, JSON.stringify(product));
  }

  listDecisionRecords(limit = 200, includeDeleted = false): DecisionRecord[] {
    const rows: Record<string, unknown>[] = this.database
      .prepare(
        `
        SELECT payload
        FROM growth_decision_record
        ORDER BY created_at DESC
        LIMIT ?
      `,
      )
      .all(limit);
    const records: DecisionRecord[] = rows.map(
      (row: Record<string, unknown>): DecisionRecord =>
        this.parsePayload<DecisionRecord>(row.payload),
    );
    return includeDeleted
      ? records
      : records.filter((record: DecisionRecord): boolean => !record.deletedAt);
  }

  getDecisionRecord(id: string): DecisionRecord | undefined {
    const row: Record<string, unknown> | undefined = this.database
      .prepare('SELECT payload FROM growth_decision_record WHERE id = ?')
      .get(id);
    return row ? this.parsePayload<DecisionRecord>(row.payload) : undefined;
  }

  saveDecisionRecord(record: DecisionRecord): void {
    this.database
      .prepare(
        `
        INSERT INTO growth_decision_record (
          id, product_id, status, created_at, updated_at, payload
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          product_id = excluded.product_id,
          status = excluded.status,
          updated_at = excluded.updated_at,
          payload = excluded.payload
      `,
      )
      .run(
        record.id,
        record.productId,
        record.status,
        record.createdAt,
        new Date().toISOString(),
        JSON.stringify(record),
      );
  }

  appendActivity(input: DecisionActivityInput): void {
    const createdAt: string = new Date().toISOString();
    this.database
      .prepare(
        `
        INSERT INTO growth_decision_activity (
          id, case_id, action, actor, detail, metadata, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        randomUUID(),
        input.caseId,
        input.action,
        input.actor,
        input.detail,
        JSON.stringify(input.metadata),
        createdAt,
      );
  }

  listActivities(recordId: string, limit = 100): GrowthDecisionActivity[] {
    const rows: Record<string, unknown>[] = this.database
      .prepare(
        `SELECT id, case_id, action, actor, detail, metadata, created_at
         FROM growth_decision_activity
         WHERE case_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(recordId, limit);
    return rows.map((row) => ({
      id: String(row.id),
      recordId: String(row.case_id),
      action: String(row.action),
      actor: String(row.actor),
      detail: String(row.detail),
      metadata: this.parsePayload<Record<string, string>>(row.metadata),
      createdAt: String(row.created_at),
    }));
  }

  listFetchRuns(productId?: string, limit = 100): GrowthFetchRun[] {
    const rows: Record<string, unknown>[] = productId
      ? this.database
          .prepare(
            'SELECT payload FROM growth_fetch_run WHERE product_id = ? ORDER BY started_at DESC LIMIT ?',
          )
          .all(productId, limit)
      : this.database
          .prepare(
            'SELECT payload FROM growth_fetch_run ORDER BY started_at DESC LIMIT ?',
          )
          .all(limit);
    return rows.map((row) => this.parsePayload<GrowthFetchRun>(row.payload));
  }

  saveFetchRun(run: GrowthFetchRun): void {
    this.database
      .prepare(
        `
        INSERT INTO growth_fetch_run (id, product_id, status, started_at, payload)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          product_id = excluded.product_id,
          status = excluded.status,
          started_at = excluded.started_at,
          payload = excluded.payload
      `,
      )
      .run(
        run.id,
        run.productId || null,
        run.status,
        run.startedAt,
        JSON.stringify(run),
      );
  }

  listDataSnapshots(productId: string, limit = 90): GrowthDataSnapshot[] {
    const rows: Record<string, unknown>[] = this.database
      .prepare(
        `SELECT payload FROM growth_metric_snapshot
         WHERE product_id = ? ORDER BY data_date DESC LIMIT ?`,
      )
      .all(productId, limit);
    return rows.map(
      (row: Record<string, unknown>): GrowthDataSnapshot =>
        this.parsePayload<GrowthDataSnapshot>(row.payload),
    );
  }

  listCampaignSnapshots(productId: string): CampaignDailySnapshot[] {
    return this.database
      .prepare(
        'SELECT payload FROM growth_campaign_snapshot WHERE product_id = ? ORDER BY data_date DESC',
      )
      .all(productId)
      .map(
        (row: Record<string, unknown>): CampaignDailySnapshot =>
          this.parsePayload<CampaignDailySnapshot>(row.payload),
      );
  }

  listCampaignOwners(productIds: string[]) {
    // Only legacy operations without frozen product evidence need this lookup.
    // Project ownership in SQLite so historical metrics and breakdowns stay on disk.
    return this.database
      .prepare(
        `SELECT DISTINCT product_id AS productId,
        json_extract(payload, '$.accountId') AS accountId,
        json_extract(payload, '$.campaignId') AS campaignId
        FROM growth_campaign_snapshot
        WHERE product_id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(productIds));
  }

  saveCampaignSnapshot(snapshot: CampaignDailySnapshot): void {
    this.database
      .prepare(
        `INSERT INTO growth_campaign_snapshot (campaign_key, product_id, data_date, payload)
      VALUES (?, ?, ?, ?) ON CONFLICT(campaign_key, data_date) DO UPDATE SET payload = excluded.payload`,
      )
      .run(
        snapshot.key,
        snapshot.productId,
        snapshot.dataDate,
        JSON.stringify(snapshot),
      );
  }

  getFetchCheckpoint(key: string): GrowthFetchCheckpoint | undefined {
    const row = this.database
      .prepare(
        'SELECT payload FROM growth_fetch_checkpoint WHERE checkpoint_key = ?',
      )
      .get(key);
    return row
      ? this.parsePayload<GrowthFetchCheckpoint>(row.payload)
      : undefined;
  }

  saveFetchCheckpoint(value: GrowthFetchCheckpoint): void {
    this.database
      .prepare(
        'INSERT INTO growth_fetch_checkpoint (checkpoint_key, updated_at, payload) VALUES (?, ?, ?) ON CONFLICT(checkpoint_key) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload',
      )
      .run(value.key, value.updatedAt, JSON.stringify(value));
  }

  pruneFetchCheckpoints(): void {
    this.database
      .prepare('DELETE FROM growth_fetch_checkpoint WHERE updated_at < ?')
      .run(new Date(Date.now() - 48 * 3600_000).toISOString());
  }

  saveDataSnapshot(snapshot: GrowthDataSnapshot): void {
    this.database
      .prepare(
        `INSERT INTO growth_metric_snapshot (
           id, product_id, data_date, updated_at, payload
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(product_id, data_date) DO UPDATE SET
           id = excluded.id,
           updated_at = excluded.updated_at,
           payload = excluded.payload`,
      )
      .run(
        snapshot.id,
        snapshot.productId,
        snapshot.dataDate,
        snapshot.fetchedAt,
        JSON.stringify(snapshot),
      );
  }

  listMonitoringSnapshots(
    recordId: string,
    limit = 240,
  ): GrowthMonitoringSnapshot[] {
    const rows: Record<string, unknown>[] = this.database
      .prepare(
        `SELECT payload FROM growth_monitoring_snapshot
         WHERE record_id = ? ORDER BY observed_at DESC LIMIT ?`,
      )
      .all(recordId, limit);
    return rows.map(
      (row: Record<string, unknown>): GrowthMonitoringSnapshot =>
        this.parsePayload<GrowthMonitoringSnapshot>(row.payload),
    );
  }

  saveMonitoringSnapshot(snapshot: GrowthMonitoringSnapshot): void {
    this.database
      .prepare(
        `INSERT INTO growth_monitoring_snapshot (
           id, record_id, product_id, subject_type, observed_at, payload
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshot.id,
        snapshot.recordId,
        snapshot.productId,
        snapshot.subjectType,
        snapshot.observedAt,
        JSON.stringify(snapshot),
      );
  }

  resetGrowthHistory(): GrowthHistoryResetResult {
    const countRows = (tableName: string): number => {
      const row: Record<string, unknown> = this.database
        .prepare(`SELECT COUNT(*) AS count FROM ${tableName}`)
        .get() || { count: 0 };
      return Number(row.count || 0);
    };
    const deleted: GrowthHistoryResetResult['deleted'] = {
      fetchRuns: countRows('growth_fetch_run'),
      snapshots:
        countRows('growth_metric_snapshot') +
        countRows('growth_campaign_snapshot'),
      decisionRecords: countRows('growth_decision_record'),
      activities: countRows('growth_decision_activity'),
      mavisJobs: countRows('growth_mavis_job'),
      monitoringSnapshots: countRows('growth_monitoring_snapshot'),
    };
    const products: GrowthProduct[] = this.listProducts();
    const resetAt: string = new Date().toISOString();

    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.exec(`
        DELETE FROM growth_decision_activity;
        DELETE FROM growth_mavis_job;
        DELETE FROM growth_decision_record;
        DELETE FROM growth_fetch_run;
        DELETE FROM growth_fetch_checkpoint;
        DELETE FROM growth_metric_snapshot;
        DELETE FROM growth_campaign_snapshot;
        DELETE FROM growth_monitoring_snapshot;
      `);
      const updateProduct = this.database.prepare(
        'UPDATE growth_product SET payload = ?, updated_at = ? WHERE id = ?',
      );
      for (const product of products) {
        const resetProduct: GrowthProduct = { ...product };
        delete resetProduct.lastSyncAt;
        delete resetProduct.latestMetricValues;
        updateProduct.run(JSON.stringify(resetProduct), resetAt, product.id);
      }
      this.database
        .prepare(
          `INSERT INTO growth_history_reset_audit
           (id, reset_at, deleted_counts) VALUES (?, ?, ?)`,
        )
        .run(randomUUID(), resetAt, JSON.stringify(deleted));
      this.database.exec('COMMIT;');
    } catch (error: unknown) {
      this.database.exec('ROLLBACK;');
      throw error;
    }

    return {
      resetAt,
      deleted,
      preserved: {
        products: products.length,
        metricStandards: products.reduce(
          (total: number, product: GrowthProduct): number =>
            total + product.metrics.length,
          0,
        ),
      },
    };
  }

  listMavisJobs(judgmentId?: string, limit = 100): GrowthMavisJob[] {
    const rows: Record<string, unknown>[] = judgmentId
      ? this.database
          .prepare(
            `SELECT payload FROM growth_mavis_job
             WHERE judgment_id = ? ORDER BY created_at DESC LIMIT ?`,
          )
          .all(judgmentId, limit)
      : this.database
          .prepare(
            'SELECT payload FROM growth_mavis_job ORDER BY created_at DESC LIMIT ?',
          )
          .all(limit);
    return rows.map(
      (row: Record<string, unknown>): GrowthMavisJob =>
        this.parsePayload<GrowthMavisJob>(row.payload),
    );
  }

  getMavisJob(id: string): GrowthMavisJob | undefined {
    const row: Record<string, unknown> | undefined = this.database
      .prepare('SELECT payload FROM growth_mavis_job WHERE id = ?')
      .get(id);
    return row ? this.parsePayload<GrowthMavisJob>(row.payload) : undefined;
  }

  saveMavisJob(job: GrowthMavisJob): void {
    this.database
      .prepare(
        `INSERT INTO growth_mavis_job (
           id, judgment_id, product_id, status, created_at, payload
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           judgment_id = excluded.judgment_id,
           product_id = excluded.product_id,
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(
        job.id,
        job.judgmentId,
        job.productId,
        job.status,
        job.createdAt,
        JSON.stringify(job),
      );
  }

  claimNextMavisJob(workerId: string): GrowthMavisJob | undefined {
    const now: Date = new Date();
    const runningRows: Record<string, unknown>[] = this.database
      .prepare(
        `SELECT payload FROM growth_mavis_job
         WHERE status = 'running' ORDER BY created_at ASC`,
      )
      .all();
    for (const runningRow of runningRows) {
      const running: GrowthMavisJob = this.parsePayload<GrowthMavisJob>(
        runningRow.payload,
      );
      const leaseExpiresAt: number = running.leaseExpiresAt
        ? new Date(running.leaseExpiresAt).getTime()
        : new Date(running.startedAt || running.createdAt).getTime() +
          25 * 60 * 1000;
      if (leaseExpiresAt > now.getTime()) continue;
      const recovered: GrowthMavisJob = {
        ...running,
        status: 'queued',
        workerId: undefined,
        startedAt: undefined,
        leaseExpiresAt: undefined,
        error: '上一次 Codex 执行超时，已自动重新排队',
      };
      this.saveMavisJob(recovered);
    }
    const row: Record<string, unknown> | undefined = this.database
      .prepare(
        `SELECT payload FROM growth_mavis_job
         WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`,
      )
      .get();
    if (!row) return undefined;
    const queued: GrowthMavisJob = this.parsePayload<GrowthMavisJob>(
      row.payload,
    );
    const claimed: GrowthMavisJob = {
      ...queued,
      status: 'running',
      workerId,
      attempt: queued.attempt + 1,
      startedAt: new Date().toISOString(),
      leaseExpiresAt: new Date(now.getTime() + 25 * 60 * 1000).toISOString(),
    };
    const result = this.database
      .prepare(
        `UPDATE growth_mavis_job SET status = ?, payload = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(claimed.status, JSON.stringify(claimed), claimed.id);
    return result.changes === 1 ? claimed : undefined;
  }

  private initializeSchema(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS growth_operation_observation (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, campaign_id TEXT NOT NULL, observed_at TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS growth_operation_observation_campaign ON growth_operation_observation(account_id, campaign_id, observed_at);
      CREATE TABLE IF NOT EXISTS growth_adjustment_job (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS growth_operation_evidence (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS growth_campaign_recommendation (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS growth_skill_report (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS growth_meta_operation (
        id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS growth_meta_entity (
        account_id TEXT NOT NULL, id TEXT NOT NULL, fetched_at TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (account_id, id)
      );
      CREATE TABLE IF NOT EXISTS growth_bi_cache (cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS growth_bi_cache_age ON growth_bi_cache(julianday(json_extract(payload, '$.updatedAt')));
      CREATE TABLE IF NOT EXISTS growth_fetch_checkpoint (
        checkpoint_key TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS growth_campaign_snapshot (
        campaign_key TEXT NOT NULL, product_id TEXT NOT NULL, data_date TEXT NOT NULL,
        payload TEXT NOT NULL, PRIMARY KEY (campaign_key, data_date)
      );
      CREATE INDEX IF NOT EXISTS growth_campaign_product_date ON growth_campaign_snapshot(product_id, data_date);
      CREATE TABLE IF NOT EXISTS growth_product (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS growth_decision_record (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES growth_product(id)
      );

      CREATE INDEX IF NOT EXISTS idx_growth_record_product
        ON growth_decision_record(product_id);
      CREATE INDEX IF NOT EXISTS idx_growth_record_status
        ON growth_decision_record(status);
      CREATE INDEX IF NOT EXISTS idx_growth_record_created
        ON growth_decision_record(created_at DESC);

      CREATE TABLE IF NOT EXISTS growth_decision_activity (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail TEXT NOT NULL,
        metadata TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_growth_activity_case
        ON growth_decision_activity(case_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS growth_fetch_run (
        id TEXT PRIMARY KEY,
        product_id TEXT,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES growth_product(id)
      );

      CREATE INDEX IF NOT EXISTS idx_growth_fetch_product
        ON growth_fetch_run(product_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS growth_metric_snapshot (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        data_date TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE(product_id, data_date),
        FOREIGN KEY (product_id) REFERENCES growth_product(id)
      );

      CREATE INDEX IF NOT EXISTS idx_growth_snapshot_product_date
        ON growth_metric_snapshot(product_id, data_date DESC);

      CREATE TABLE IF NOT EXISTS growth_monitoring_snapshot (
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        subject_type TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES growth_product(id)
      );

      CREATE INDEX IF NOT EXISTS idx_growth_monitoring_record_time
        ON growth_monitoring_snapshot(record_id, observed_at DESC);

      CREATE TABLE IF NOT EXISTS growth_mavis_job (
        id TEXT PRIMARY KEY,
        judgment_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        FOREIGN KEY (product_id) REFERENCES growth_product(id)
      );

      CREATE INDEX IF NOT EXISTS idx_growth_mavis_job_status
        ON growth_mavis_job(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_growth_mavis_job_judgment
        ON growth_mavis_job(judgment_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS growth_history_reset_audit (
        id TEXT PRIMARY KEY,
        reset_at TEXT NOT NULL,
        deleted_counts TEXT NOT NULL
      );
    `);
  }

  private seedWingslite(): void {
    if (this.getProduct(WINGSLITE_PRODUCT_ID)) return;

    const product: GrowthProduct = {
      id: WINGSLITE_PRODUCT_ID,
      name: 'Wingslite',
      status: 'active',
      targetMetric: 'd0_roas',
      channel: 'facebook',
      accountId:
        '2540310543056369,1488251649657730,1733669357668273,' +
        '912419838148429,4559331474385863,1633581281710424',
      accountIds: [
        '2540310543056369',
        '1488251649657730',
        '1733669357668273',
        '912419838148429',
        '4559331474385863',
        '1633581281710424',
      ],
      dataDelayMinutes: 60,
      skillVersion: 'wingslite-facebook-decision',
      analysisMode: 'product_skill',
      dorisSource:
        'bi_ads.ads_paid_acquisition_daily + ' +
        'bi_ads.ads_paid_acquisition_cohort_metric',
      thresholds: {
        status: 'calibration_required',
        markets: 'IN,PK',
        cohortMaturityHours: 72,
        increaseEnabled: false,
        decreaseEnabled: false,
      },
      metrics: DEFAULT_GROWTH_METRICS,
    };
    this.saveProduct(product);
  }

  private parsePayload<T>(value: unknown): T {
    if (typeof value !== 'string') {
      throw new Error('本地数据库记录格式错误');
    }
    return JSON.parse(value) as T;
  }

  private normalizeProduct(product: GrowthProduct): GrowthProduct {
    return {
      ...product,
      analysisMode: product.analysisMode || 'product_skill',
      accountIds: product.accountIds || [],
      adAccounts:
        product.adAccounts ||
        (product.accountIds || []).map((accountId: string) => ({
          id: accountId,
          activityStatus: 'unknown',
          spend30d: 0,
          impressions30d: 0,
          discoveredAt: product.lastSyncAt || '1970-01-01T00:00:00.000Z',
          updatedAt: product.lastSyncAt || '1970-01-01T00:00:00.000Z',
          source: 'legacy_config',
        })),
      metrics: this.normalizeMetrics(product.metrics || []),
    };
  }

  private normalizeMetrics(
    metrics: GrowthMetricDefinition[],
  ): GrowthMetricDefinition[] {
    const savedMetrics = new Map(metrics.map((metric) => [metric.key, metric]));
    return DEFAULT_GROWTH_METRICS.map((definition) => {
      const saved = savedMetrics.get(definition.key);
      const legacyThreshold = saved?.anomalyThreshold;
      const lowerBound =
        saved?.lowerBound ??
        (saved?.direction === 'higher' ? legacyThreshold : undefined);
      const upperBound =
        saved?.upperBound ??
        (saved?.direction === 'lower' ? legacyThreshold : undefined);
      return {
        ...definition,
        standardValue: saved?.standardValue,
        lowerBound,
        upperBound,
        updatedAt: saved?.updatedAt,
        updatedBy: saved?.updatedBy,
      };
    });
  }
}

export { DEFAULT_GROWTH_METRICS };
export type { DecisionActivityInput, DecisionRecord };
