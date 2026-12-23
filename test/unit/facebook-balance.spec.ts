jest.mock('@nestjs/common', () => ({
  ...jest.requireActual('@nestjs/common'),
  Get: () => () => undefined,
  Post: () => () => undefined,
  Header: () => () => undefined,
  Controller: () => () => undefined,
}));
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FacebookBalanceController } from '../../server/modules/growth-decision/facebook-balance.controller';
import type { MetaAdjustmentService } from '../../server/modules/growth-decision/meta-adjustment.service';
import { centerIdentity } from '../../server/common/utils/center-identity';
import { facebookBalanceProduct } from '../../shared/facebook-balances';
import { readFacebookBalancePage } from '../../shared/meta-adjustment';

test('keeps accessible accounts and distinguishes missing amounts from zero', async () => {
  const page = await readFacebookBalancePage(
    async (path, { fields, after }) => {
      expect(path).toBe('me/adaccounts');
      expect(after).toBe('cursor');
      if (fields.includes('spend_cap')) throw new Error('#200 permission');
      return {
        data: [
          {
            account_id: '123',
            name: 'Ad',
            currency: 'USD',
            balance: '0',
            amount_spent: '12345',
          },
        ],
        paging: { next: 'private-url', cursors: { after: 'next' } },
      };
    },
    'cursor',
  );
  expect(page).toEqual({
    rows: [
      {
        id: '123',
        name: 'Ad',
        currency: 'USD',
        balance: '0',
        spend_cap: null,
        amount_spent: '12345',
      },
    ],
    next: 'next',
  });
});

test('paginates once across system token viewers, persists half-day slots and allows manual refresh', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fb-balances-'));
  try {
    jest.spyOn(process, 'cwd').mockReturnValue(root);
    let now = Date.parse('2026-11-23T02:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mkdirSync(join(root, 'runtime'));
    const file = join(root, 'runtime/meta-system-token');
    writeFileSync(file, 'systemTokenExample123', { mode: 0o600 });
    const billingPage = jest.fn(async (after?: string, owner?: string) => {
      const user = 'system';
      expect(owner).toBe(after ? user : undefined);
      return {
        ownerId: user,
        rows: [{ id: user + (after || '1') }],
        next: after ? null : '2',
      };
    });
    const make = () =>
      new FacebookBalanceController({
        billingPage,
      } as unknown as MetaAdjustmentService);
    const controller = make();
    await centerIdentity.run('alice', async () => {
      const [first] = await Promise.all([controller.list(), controller.list()]);
      expect(first.rows.map((r) => r.id)).toEqual(['system1', 'system2']);
      await make().list();
      expect(billingPage).toHaveBeenCalledTimes(2);
      await controller.refresh();
      expect(billingPage).toHaveBeenCalledTimes(4);
      now += 7 * 3600000;
      await controller.list();
      expect(billingPage).toHaveBeenCalledTimes(4);
      now += 3600000;
      await controller.list();
      expect(billingPage).toHaveBeenCalledTimes(6);
    });
    for (const viewer of ['bob', 'jsa', 'growth', 'fjx', 'lzx']) {
      const report = await centerIdentity.run(viewer, () => controller.list());
      expect(report.rows.map((r) => r.id)).toEqual(['system1', 'system2']);
      expect(report).not.toHaveProperty('binding');
    }
    expect(billingPage).toHaveBeenCalledTimes(6);
    await centerIdentity.run('fjx', () => controller.refresh());
    expect(billingPage).toHaveBeenCalledTimes(8);
    writeFileSync(file, 'otherExampleToken12345');
    expect(
      (await centerIdentity.run('alice', () => controller.snapshot())).rows,
    ).toEqual([]);
    await expect(controller.list()).rejects.toThrow('登录');
  } finally {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});

test('identifies the product and platform independently of account name case', () => {
  expect(facebookBalanceProduct('agency-Mellow-iOS-01')).toBe('mellow iOS');
  expect(facebookBalanceProduct('MELLOW-andr-UK')).toBe('mellow 安卓');
  expect(facebookBalanceProduct('agency-Milo-and-01')).toBe('milo 安卓');
  expect(facebookBalanceProduct('agency-Mellow-andrew')).toBe('');
});
