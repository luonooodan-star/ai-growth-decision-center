import { mkdirSync, writeFileSync } from 'node:fs';
import { BadRequestException } from '@nestjs/common';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetaAdjustmentService } from '@server/modules/growth-decision/meta-adjustment.service';
import { LocalDatabaseService } from '@server/database/local-database.service';
import type { MetaAdjustmentSnapshot } from '@shared/meta-adjustment';

import { centerIdentity } from '@server/common/utils/center-identity';

const before: MetaAdjustmentSnapshot = {
  id: '111',
  accountId: '222',
  campaignId: '111',
  level: 'campaign',
  name: 'test',
  status: 'ACTIVE',
  effectiveStatus: 'ACTIVE',
  currency: 'USD',
  dailyBudget: '10000',
  budgetEditable: true,
  budgetReason: '',
};
describe('adjustment durable job lifecycle (no Meta network)', () => {
  let root: string, db: LocalDatabaseService, service: MetaAdjustmentService;
  let env: NodeJS.ProcessEnv;
  let applied: number, uncertain: boolean;
  beforeEach(() => {
    jest.spyOn(centerIdentity, 'getStore').mockReturnValue('growth');
    env = { ...process.env };
    root = mkdtempSync(join(tmpdir(), 'adjustment-job-test-'));
    process.env.GROWTH_DATABASE_PATH = join(root, 'db.sqlite');
    jest.spyOn(process, 'cwd').mockReturnValue(root);
    mkdirSync(join(root, 'runtime'));
    writeFileSync(
      join(root, 'runtime/meta-system-token'),
      'fakeSystemToken123456',
      { mode: 0o600 },
    );
    db = new LocalDatabaseService();
    service = new MetaAdjustmentService(db);
    applied = 0;
    uncertain = false;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe('https://graph.facebook.com');
      expect(url.searchParams.has('access_token')).toBe(false);
      expect(init?.headers).toEqual({
        Authorization: 'Bearer fakeSystemToken123456',
      });
      expect(init?.redirect).toBe('error');
      const id = url.pathname.split('/').pop()!;
      if (id === 'me') return Response.json({ id: '123' });
      if (id === 'act_222')
        return Response.json({
          account_id: '222',
          currency: 'USD',
          name: 'Test account',
        });
      if (init?.method === 'POST') {
        applied++;
        if (uncertain) throw Error('timeout');
        return Response.json({ success: true });
      }
      return Response.json({
        id,
        account_id: '222',
        name: 'test',
        status: applied ? 'PAUSED' : 'ACTIVE',
        effective_status: 'ACTIVE',
        objective: 'APP_INSTALLS',
        daily_budget: '10000',
      });
    });
  });
  afterEach(() => {
    centerIdentity.disable();
    db.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
    process.env = env;
    jest.restoreAllMocks();
  });
  it('exposes safe numeric Meta code and only treats authentication failures as unauthorized', async () => {
    const identity = jest.spyOn(service, 'identity');
    for (const [category, code, status] of [
      ['authentication', 190, 'unauthorized'],
      ['rate_limit', 17, 'unavailable'],
    ] as const) {
      identity.mockRejectedValueOnce(
        new BadRequestException({
          diagnostic: `META_${category.toUpperCase()}`,
          metaFailure: {
            category,
            code,
            subcode: 463,
            message: 'secret upstream details',
          },
        }),
      );
      const result = await service.authorizationStatus();
      expect(result.status).toBe(status);
      expect(result.reason).toContain(`Meta #${code}/463`);
      expect(JSON.stringify(result)).not.toContain('secret upstream details');
    }
  });
  it('reports a timeout separately without exposing raw upstream errors', async () => {
    jest.spyOn(service, 'identity').mockRejectedValueOnce(
      new BadRequestException({
        diagnostic: 'META_TIMEOUT',
        message: 'private upstream detail',
        uncertain: true,
      }),
    );
    const result = await service.authorizationStatus();
    expect(result).toMatchObject({
      status: 'unavailable',
      diagnostic: 'META_TIMEOUT',
    });
    expect(result.reason).toContain('45 秒');
    expect(JSON.stringify(result)).not.toContain('private upstream detail');
    expect(applied).toBe(0);
  });
  it('reports authorization only after identity succeeds; failures do not claim authorization', async () => {
    expect(await service.authorizationStatus()).toMatchObject({
      status: 'authorized',
      ownerId: '123',
    });
    jest
      .spyOn(service, 'identity')
      .mockRejectedValueOnce(new Error('network unavailable'));
    expect(await service.authorizationStatus()).toMatchObject({
      status: 'unavailable',
    });
    expect(await service.authorizationStatus()).toMatchObject({
      status: 'authorized',
    });
    expect(applied).toBe(0);
  });
  test('same Meta identity cannot submit another center user preview', async () => {
    const job = await service.preview([{ before, status: 'PAUSED' }]);
    expect(job.centerUsername).toBe('growth');
    jest.mocked(centerIdentity.getStore).mockReturnValue('fjx');
    expect(await service.list()).toEqual([]);
    await expect(service.submit(job.id)).rejects.toThrow('当前用户');
    expect(applied).toBe(0);
  });
  test('missing configuration never falls back to personal login', async () => {
    rmSync(join(root, 'runtime/meta-system-token'));
    expect(await service.authorizationStatus()).toMatchObject({
      status: 'unauthorized',
      diagnostic: 'TOKEN_REQUIRED',
    });
    await expect(
      service.preview([{ before, status: 'PAUSED' }]),
    ).rejects.toThrow('系统用户');
    expect(fetch).not.toHaveBeenCalled();
  });
  test('bounded account lookup and campaign resolution use shared Graph reads', async () => {
    expect(await service.accountNames(['222', '222'])).toEqual({
      accounts: [{ id: '222', name: 'Test account' }],
    });
    await expect(service.accountNames(['bad'])).rejects.toThrow('ID 无效');
    await expect(service.accountNames(Array(11).fill('222'))).rejects.toThrow(
      'ID 无效',
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    jest.mocked(centerIdentity.getStore).mockReturnValue('fjx');
    expect(await service.campaignAccounts(['111'])).toMatchObject({
      ownerId: '123',
      campaigns: [{ campaignId: '111', accountId: '222' }],
    });
    expect(applied).toBe(0);
  });
  test('expired system token reports numeric code without Graph response text', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 190, message: 'private upstream detail' } },
          { status: 400 },
        ),
      );
    const result = await service.authorizationStatus();
    expect(result.status).toBe('unauthorized');
    expect(result.reason).toContain('#190');
    expect(JSON.stringify(result)).not.toContain('private upstream');
  });
  test('token changes between preview and submit require matching owner', async () => {
    const preview = await service.preview([{ before, status: 'PAUSED' }]);
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ id: '999' }));
    await expect(service.submit(preview.id)).rejects.toThrow('当前用户');
    expect(applied).toBe(0);
  });
  test('rotation blocks pending writes even for the same system user', async () => {
    const preview = await service.preview([{ before, status: 'PAUSED' }]);
    writeFileSync(
      join(root, 'runtime/meta-system-token'),
      'otherSystemToken123',
    );
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ id: '123' }));
    await expect(service.submit(preview.id)).rejects.toThrow('重新预检');
    expect(applied).toBe(0);
  });
  test('shared system identity reads live balances with opaque cursor, no personal login', async () => {
    jest.mocked(centerIdentity.getStore).mockReturnValue(undefined);
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ id: '123' }))
      .mockResolvedValueOnce(
        Response.json({
          data: [
            {
              account_id: '222',
              name: 'FB',
              currency: 'USD',
              balance: '0',
              spend_cap: '1000',
              amount_spent: '150',
            },
          ],
        }),
      );
    const result = await service.billingPage('cursor', '123');
    expect(result.rows[0]).toMatchObject({
      id: '222',
      balance: '0',
      spend_cap: '1000',
      amount_spent: '150',
    });
    const [url, options] = jest.mocked(fetch).mock.calls[1];
    expect(new URL(String(url)).pathname).toBe('/v26.0/me/adaccounts');
    expect(new URL(String(url)).searchParams.get('after')).toBe('cursor');
    expect(options?.headers).toEqual({
      Authorization: 'Bearer fakeSystemToken123456',
    });
  });
  test('preview never writes Meta; explicit submit is idempotent and audited', async () => {
    const preview = await service.preview([{ before, status: 'PAUSED' }]);
    expect(applied).toBe(0);
    await service.submit(preview.id);
    await new Promise((resolve) => setImmediate(resolve));
    await service.submit(preview.id);
    expect(applied).toBe(1);
    const saved = db.listAdjustmentJobs()[0];
    expect(saved.state).toBe('completed');
    expect(saved.items[0].after?.status).toBe('PAUSED');
    expect(saved.items[0].evidence?.capturedAt).toBeDefined();
    expect(saved.items[0].evidence?.baseline).toBeUndefined();
    expect(saved.items[0].evidence?.note).toContain('没有唯一匹配');
    expect(JSON.stringify(saved)).not.toContain('fakeSystemToken123456');
  });
  test('rejects no-session and duplicate targets before execution', async () => {
    jest.mocked(centerIdentity.getStore).mockReturnValueOnce(undefined);
    await expect(
      service.preview([{ before, status: 'PAUSED' }]),
    ).rejects.toThrow();
    await expect(
      service.preview([
        { before, status: 'PAUSED' },
        { before, dailyBudget: '10' },
      ]),
    ).rejects.toThrow('重复');
    expect(applied).toBe(0);
  });
  test('restart marks inflight job uncertain, never resends', async () => {
    const preview = await service.preview([{ before, status: 'PAUSED' }]);
    preview.state = 'running';
    preview.items[0].state = 'running';
    db.saveAdjustmentJob(preview);
    service = new MetaAdjustmentService(db);
    const recovered = db.listAdjustmentJobs()[0];
    expect(recovered.state).toBe('interrupted');
    expect(recovered.items[0].state).toBe('uncertain');
    await service.submit(recovered.id);
    expect(applied).toBe(0);
  });
  test('ambiguous mutation stops subsequent items and does not retry', async () => {
    uncertain = true;
    const preview = await service.preview([
      { before, status: 'PAUSED' },
      { before: { ...before, id: '555', campaignId: '555' }, status: 'PAUSED' },
    ]);
    await service.submit(preview.id);
    await new Promise((resolve) => setImmediate(resolve));
    const result = db.listAdjustmentJobs()[0];
    expect(result.items.map((item) => item.state)).toEqual([
      'uncertain',
      'failed',
    ]);
    expect(applied).toBe(1);
  });
  test('expired confirmation cannot execute', async () => {
    const preview = await service.preview([{ before, status: 'PAUSED' }]);
    preview.createdAt = new Date(Date.now() - 11 * 60000).toISOString();
    db.saveAdjustmentJob(preview);
    await expect(service.submit(preview.id)).rejects.toThrow('过期');
    expect(applied).toBe(0);
  });
});
