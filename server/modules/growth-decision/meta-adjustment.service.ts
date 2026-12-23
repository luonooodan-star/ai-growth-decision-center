import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { randomUUID, createHmac } from 'node:crypto';
import {
  systemGraph,
  systemCredential,
  applyChange,
  resolveAds,
} from './meta-system';
import {
  readAdjustmentSnapshot,
  resolveCampaignAccounts,
  probeMetaAccountBilling,
  readFacebookBalancePage,
} from '@shared/meta-adjustment';
import { centerIdentity } from '../../common/utils/center-identity';
import { AdjustmentLocks } from '../../common/utils/adjustment-locks';
import { LocalDatabaseService } from '@server/database/local-database.service';
import {
  validateAdjustmentChange,
  sanitizeMetaFailure,
  validateAdjustmentTarget,
  type MetaAdjustmentChange,
  type MetaAdjustmentJob,
  type MetaAdjustmentSnapshot,
  type MetaAdjustmentTarget,
} from '@shared/meta-adjustment';

// Bind each preview to this credential without persisting a reusable token fingerprint.
function previewBinding(revision: string, id: string) {
  return createHmac('sha256', revision).update(id).digest('hex');
}
@Injectable()
export class MetaAdjustmentService {
  private readonly logger = new Logger(MetaAdjustmentService.name);
  private readonly executionLocks = new AdjustmentLocks();
  constructor(private readonly db: LocalDatabaseService) {
    for (const job of db.listAdjustmentJobs())
      if (job.state === 'running') {
        job.state = 'interrupted';
        job.completedAt = new Date().toISOString();
        for (const item of job.items)
          if (item.state === 'running' || item.state === 'pending') {
            item.error =
              item.state === 'running'
                ? '服务重启，提交结果不确定，请核对 Meta，勿直接重试'
                : '服务重启，尚未执行';
            item.state = item.state === 'running' ? 'uncertain' : 'failed';
          }
        db.saveAdjustmentJob(job);
      }
  }
  billingPage(after?: string, ownerId?: string, revision?: string) {
    return systemGraph(
      async (graph, id) => ({
        ownerId: id,
        ...(await readFacebookBalancePage(graph, after)),
      }),
      { ownerId, revision },
    );
  }
  async authorizationStatus() {
    if (!centerIdentity.getStore())
      throw new UnauthorizedException('请登录决策中心');
    try {
      const ownerId = await this.identity();
      return {
        status: 'authorized',
        ownerId,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      const response =
        error instanceof BadRequestException ? error.getResponse() : undefined;
      const code =
        error instanceof UnauthorizedException
          ? 'AUTH_REQUIRED'
          : typeof response === 'object' && 'diagnostic' in response
            ? String(response.diagnostic)
            : 'CHECK_FAILED';
      const metaFailure =
        typeof response === 'object' && 'metaFailure' in response
          ? sanitizeMetaFailure(response.metaFailure)
          : undefined;
      const metaCode =
        metaFailure?.code === undefined
          ? ''
          : `（Meta #${metaFailure.code}${metaFailure.subcode === undefined ? '' : `/${metaFailure.subcode}`}）`;
      this.logger.warn(`Meta 系统用户检测未通过 · ${code}${metaCode}`);
      const reasons: Record<string, string> = {
        AUTH_REQUIRED: '需要登录决策中心',
        TOKEN_REQUIRED: '请管理员在公司 Mac 配置 Meta 系统用户 Token',
        META_TIMEOUT: 'Meta API 在 45 秒内未响应，请稍后重试。',
        CHECK_FAILED:
          '连接检查未完成，需检查服务配置及日志；当前不能确认授权状态。',
      };
      return {
        status:
          error instanceof UnauthorizedException ||
          code === 'TOKEN_REQUIRED' ||
          metaFailure?.category === 'authentication'
            ? 'unauthorized'
            : 'unavailable',
        diagnostic: code,
        reason: metaFailure
          ? metaFailure.message + metaCode
          : reasons[code] || reasons.CHECK_FAILED,
        metaFailure,
        checkedAt: new Date().toISOString(),
      };
    }
  }
  billingProbe() {
    return systemGraph(probeMetaAccountBilling);
  }
  async accountNames(ids: string[]) {
    if (
      !Array.isArray(ids) ||
      ids.length > 10 ||
      ids.some((id) => typeof id !== 'string' || !/^\d{1,40}$/.test(id))
    )
      throw new BadRequestException('广告账户 ID 无效');
    return systemGraph(
      async (graph) => {
        const accounts: { id: string; name: string }[] = [];
        await Promise.all(
          [...new Set(ids)].map(async (id) => {
            try {
              const r = await graph('act_' + id, { fields: 'account_id,name' });
              if (String(r.account_id) === id && typeof r.name === 'string')
                accounts.push({ id, name: r.name });
            } catch {
              /* inaccessible accounts retain their numeric ID */
            }
          }),
        );
        return { accounts };
      },
      { display: true },
    );
  }
  async campaignAccounts(ids: string[]) {
    if (!centerIdentity.getStore())
      throw new UnauthorizedException('请登录决策中心');
    if (
      !Array.isArray(ids) ||
      ids.length > 10 ||
      ids.some((id) => typeof id !== 'string' || !/^\d{1,40}$/.test(id))
    )
      throw new BadRequestException('广告系列 ID 无效');
    return systemGraph(
      async (graph, ownerId) => ({
        ownerId,
        ...(await resolveCampaignAccounts([...new Set(ids)], graph)),
      }),
      { display: true },
    );
  }
  async identity(): Promise<string> {
    if (!centerIdentity.getStore())
      throw new UnauthorizedException('请登录决策中心');
    return systemGraph(async (_, owner) => owner);
  }
  async inspect(
    target: MetaAdjustmentTarget,
    creative = false,
  ): Promise<MetaAdjustmentSnapshot[]> {
    validateAdjustmentTarget(target);
    return systemGraph(
      async (graph) =>
        creative
          ? resolveAds(target, graph)
          : [await readAdjustmentSnapshot(target, graph)],
      { display: true },
    );
  }
  async preview(changes: MetaAdjustmentChange[]): Promise<MetaAdjustmentJob> {
    if (!Array.isArray(changes) || !changes.length || changes.length > 100)
      throw new BadRequestException('每批需包含 1 至 100 项修改');
    const ownerId = await this.identity();
    const revision = systemCredential().revision;
    const id = randomUUID();
    const job: MetaAdjustmentJob = {
      id,
      credentialBinding: previewBinding(revision, id),
      ownerId,
      centerUsername: centerIdentity.getStore(),
      createdAt: new Date().toISOString(),
      state: 'preview',
      items: [],
    };
    const seen = new Set<string>();
    for (const change of changes) {
      validateAdjustmentChange(change);
      const key = `${change.before.accountId}:${change.before.id}`;
      if (seen.has(key))
        throw new BadRequestException('同一对象重复提交，请合并修改');
      seen.add(key);
    }
    // Bound read concurrency; actual mutations remain strictly sequential.
    for (let offset = 0; offset < changes.length; offset += 4) {
      const items = await Promise.all(
        changes.slice(offset, offset + 4).map(async (change) => {
          const before = await systemGraph(
            (graph) => readAdjustmentSnapshot(change.before, graph),
            { ownerId, revision },
          );
          const item = {
            before,
            ...(change.status ? { status: change.status } : {}),
            ...(change.dailyBudget !== undefined
              ? { dailyBudget: change.dailyBudget }
              : {}),
            state: 'pending' as const,
          };
          validateAdjustmentChange(item);
          if (!['ACTIVE', 'PAUSED'].includes(before.status))
            throw new BadRequestException('不能调整已归档或删除的对象');
          return item;
        }),
      );
      job.items.push(...items);
    }
    if (systemCredential().revision !== revision)
      throw new BadRequestException('Token 已变更，请重新预检');
    job.createdAt = new Date().toISOString();
    this.db.saveAdjustmentJob(job);
    return job;
  }
  async list(): Promise<MetaAdjustmentJob[]> {
    const owner = await this.identity();
    return this.db
      .listAdjustmentJobs()
      .filter(
        (j) =>
          j.ownerId === owner && j.centerUsername === centerIdentity.getStore(),
      )
      .slice(0, 100);
  }
  async submit(id: string): Promise<MetaAdjustmentJob> {
    const owner = await this.identity();
    const revision = systemCredential().revision;
    const all = this.db.listAdjustmentJobs();
    const job = all.find(
      (j) =>
        j.id === id &&
        j.ownerId === owner &&
        j.centerUsername === centerIdentity.getStore(),
    );
    if (!job) throw new BadRequestException('找不到当前用户的预检任务');
    if (job.state !== 'preview') return job; // Idempotent: never replay a submitted job.
    if (job.credentialBinding !== previewBinding(revision, job.id))
      throw new BadRequestException('系统用户凭据已更换，请重新预检');
    if (Date.now() - Date.parse(job.createdAt) > 10 * 60000)
      throw new BadRequestException('确认清单已过期，请重新预检');
    if (all.some((j) => j.state === 'running'))
      throw new BadRequestException('已有调整任务执行中，请完成后再提交');
    let release: () => void;
    try {
      release = this.executionLocks.acquire(
        job.id,
        job.items.map(
          (item) => `${item.before.accountId}:${item.before.campaignId}`,
        ),
      );
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
    job.state = 'running';
    job.submittedAt = new Date().toISOString();
    try {
      this.db.saveAdjustmentJob(job);
    } catch (error) {
      release();
      throw error;
    }
    void this.run(revision, job)
      .then(release)
      .catch(() => {
        // Persistence failure: do not continue any remaining mutation. Restart recovery marks inflight rows uncertain.
        this.logger.error(
          `调整任务 ${job.id} 留档失败，已停止执行；需核对数据库与 Meta 状态`,
        );
      });
    return job;
  }
  private async run(revision: string, job: MetaAdjustmentJob): Promise<void> {
    for (const item of job.items) {
      item.state = 'running';
      item.startedAt = new Date().toISOString();
      const matches = this.db
        .listProducts()
        .filter((p) => p.channel.toLowerCase() === 'facebook')
        .map((p) => ({
          product: p,
          snapshots: this.db
            .listCampaignSnapshots(p.id)
            .filter(
              (s) =>
                s.accountId === item.before.accountId &&
                s.campaignId === item.before.campaignId &&
                Date.parse(s.fetchedAt) <= Date.parse(item.startedAt!),
            ),
        }))
        .filter((p) => p.snapshots.length);
      const match = matches.length === 1 ? matches[0] : undefined;
      const baseline = match?.snapshots.sort(
        (a, b) =>
          b.fetchedAt.localeCompare(a.fetchedAt) ||
          b.dataDate.localeCompare(a.dataDate),
      )[0];
      const recommendation = match
        ? this.db
            .listCampaignRecommendations()
            .filter(
              (r) =>
                r.productId === match.product.id &&
                r.card.snapshot.accountId === item.before.accountId &&
                r.card.snapshot.campaignId === item.before.campaignId &&
                Date.parse(r.createdAt) <= Date.parse(item.startedAt!) &&
                Date.parse(r.card.snapshot.fetchedAt) <=
                  Date.parse(item.startedAt!),
            )
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
        : undefined;
      item.evidence = {
        skillVersion: match?.product.skillVersion,
        strategies: match?.product.knowledge?.filter(
          (k) => Date.parse(k.approvedAt) <= Date.parse(item.startedAt!),
        ),
        capturedAt: item.startedAt,
        productId: match?.product.id,
        baseline,
        recommendation,
        note: baseline
          ? '提交时已保存的 Doris 系列累计快照；不是操作时刻的实时增量，需核对数据日、抓取时间和质量。'
          : '提交时没有唯一匹配的 Doris 系列快照，保留缺口，禁止用未来回填数据冒充操作前快照。',
      };
      this.db.saveAdjustmentJob(job);
      try {
        item.after = await systemGraph((graph) => applyChange(item, graph), {
          apply: true,
          ownerId: job.ownerId,
          revision,
        });
        item.state = 'succeeded';
      } catch (error) {
        const response =
          error instanceof BadRequestException
            ? error.getResponse()
            : undefined;
        const uncertain =
          typeof response === 'object' &&
          response !== null &&
          'uncertain' in response &&
          response.uncertain === true;
        item.state = uncertain ? 'uncertain' : 'failed';
        item.error = error instanceof Error ? error.message : '执行失败';
      }
      item.completedAt = new Date().toISOString();
      this.db.saveAdjustmentJob(job);
      if (item.state === 'uncertain') {
        for (const pending of job.items)
          if (pending.state === 'pending') {
            pending.state = 'failed';
            pending.error = '前项结果不确定，已停止后续执行';
          }
        break;
      }
    }
    job.state = 'completed';
    job.completedAt = new Date().toISOString();
    this.db.saveAdjustmentJob(job);
  }
}
