import { useLocation } from 'react-router-dom';
import { balanceOwner, balanceRisk } from '@shared/balance-risk';
import { useWarnings, RiskCells } from './BalanceWarnings';
import { indexItems } from './DeskTools';
import { useTask, useWorkspaceScope } from '@/components/WorkspaceTasks';
import { scheduledBalanceMinute } from '@shared/balance-schedule';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import axios from 'axios';
import type { FacebookBalanceRow } from '@shared/meta-adjustment';
import { Button } from '@/components/ui/button';
import {
  facebookBalanceProduct,
  facebookBalanceSource,
} from '@shared/facebook-balances';
import { useAuthorization } from '@/components/AuthorizationContext';
import TikTokBalancePage from './TikTokBalancePage';

export type Report = {
  rows: (FacebookBalanceRow & {
    trend?: import('@shared/desk').BalancePoint[];
    averageSpend?: number;
  })[];
  updatedAt?: string;
  error?: string;
};
const centCurrencies = new Set(
  'USD EUR GBP AUD CAD CHF CNY HKD SGD NZD BRL INR MYR THB PHP MXN AED ZAR'.split(
    ' ',
  ),
);
const wholeCurrencies = new Set(['JPY', 'KRW', 'VND', 'CLP', 'PYG']);
function money(raw: string | null, currency: string) {
  if (raw === null) return '未返回';
  if (wholeCurrencies.has(currency)) return raw;
  if (!centCurrencies.has(currency)) return raw + '（API 基本单位）';
  const digits = raw.replace(/^-/, '').padStart(3, '0');
  return (
    (raw.startsWith('-') ? '-' : '') +
    digits.slice(0, -2) +
    '.' +
    digits.slice(-2)
  );
}
function remaining(row: FacebookBalanceRow) {
  if (row.spend_cap === null) return null;
  if (BigInt(row.spend_cap) === BigInt(0)) return '无上限';
  if (row.amount_spent === null) return null;
  const left = BigInt(row.spend_cap) - BigInt(row.amount_spent);
  return left > BigInt(0) ? left : BigInt(0);
}

function compareRemaining(a: FacebookBalanceRow, b: FacebookBalanceRow) {
  const left = remaining(a);
  const right = remaining(b);
  if (left === '无上限' || right === '无上限')
    return Number(right === '无上限') - Number(left === '无上限');
  if (left === null || right === null)
    return Number(left === null) - Number(right === null);
  // Compare the displayed face values in hundredths, preserving integer precision.
  const x = centCurrencies.has(a.currency) ? left : left * BigInt(100);
  const y = centCurrencies.has(b.currency) ? right : right * BigInt(100);
  return x > y ? -1 : x < y ? 1 : 0;
}

function remainingLabel(row: FacebookBalanceRow) {
  const value = remaining(row);
  return value === '无上限'
    ? value
    : money(value?.toString() ?? null, row.currency);
}

function FacebookBalances() {
  const workspace = useWorkspaceScope();
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { username } = useAuthorization();
  const shared = facebookBalanceSource(username) !== username;
  const [product, setProduct] = useState('');
  const [keyword, setKeyword] = useState('');
  const pending = useRef<AbortController | null>(null);
  async function load(manual = false) {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      const { data } = await axios.request<Report>({
        method: manual ? 'post' : 'get',
        url: '/api/center/facebook/balances' + (manual ? '/refresh' : ''),
        signal: request.signal,
        timeout: manual ? 600000 : 10000,
      });
      if (!request.signal.aborted) {
        setReport(data);
        setError(data.error || '');
      }
    } catch (e) {
      if (!request.signal.aborted) {
        if (
          axios.isAxiosError(e) &&
          [401, 403, 409].includes(e.response?.status ?? 0)
        )
          setReport(undefined);
        setError(
          axios.isAxiosError(e)
            ? e.response?.data?.message || '查询失败，请重试'
            : '查询失败',
        );
      }
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden && scheduledBalanceMinute() !== null) void load();
    }, 60000);
    return () => {
      window.clearInterval(timer);
      pending.current?.abort();
      pending.current = null;
    };
  }, []);
  useTask(
    '/balances?channel=fb',
    'FB 余额',
    busy,
    '读取账户余额',
    error,
    () => pending.current?.abort(),
    () => void load(),
  );
  const location = useLocation();
  const query = keyword.trim().toLowerCase();
  const products = [
    ...new Set(
      (report?.rows ?? [])
        .map((row) => facebookBalanceProduct(row.name))
        .filter(Boolean),
    ),
  ].sort();
  useEffect(() => {
    if (!report && !error) return;
    const all = report?.rows || [];
    indexItems(
      workspace,
      'FB',
      all.map((r) => {
        const risk = fbRisk(r, report, error);
        return {
          title: 'FB · ' + r.name + ' · ' + r.id,
          path: '/balances?from=desk&channel=fb&account=' + r.id,
          warning: ['failed', 'low', 'urgent', 'stale'].includes(risk.level)
            ? risk.label
            : undefined,
        };
      }),
    );
  }, [workspace, report, error]);
  const filtered =
    report?.rows
      .filter(
        (row) =>
          (!product || facebookBalanceProduct(row.name) === product) &&
          (row.name.toLowerCase().includes(query) ||
            ('act_' + row.id).includes(query)),
      )
      .sort(compareRemaining) || [];
  const { rows, controls, risks, reset } = useWarnings(filtered, (r) =>
    fbRisk(r, report, error),
  );

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (
      location.pathname !== '/balances' ||
      q.get('channel') !== 'fb' ||
      !q.has('from')
    )
      return;
    setProduct(q.get('product') || '');
    setKeyword(q.get('account') || q.get('buyer') || '');
    reset();
  }, [location]);
  return (
    <section className="mx-auto max-w-6xl space-y-5 px-5 py-8">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Facebook 账户余额</h1>
          <p className="mt-2 text-sm text-slate-500">
            {shared ? '余额由 growth 的 Meta 授权同步' : '使用我的 Meta 授权'}
            ，每日北京时间 10:00 和 18:00 自动刷新。
          </p>
        </div>
        <Button
          variant="outline"
          onClick={() => void load(true)}
          disabled={busy}
        >
          {busy ? '查询中…' : '刷新余额'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
          {report?.updatedAt && ' · 下方显示上次读取的余额，请核对更新时间。'}
          {!shared && (
            <>
              {' '}
              ·{' '}
              <Link className="underline" to="/authorization">
                查看授权与连接
              </Link>
            </>
          )}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          产品
          <select
            className="rounded-md border px-3 py-2"
            value={product}
            onChange={(event) => setProduct(event.target.value)}
          >
            <option value="">全部产品</option>
            {[...new Set([...products, ...(product ? [product] : [])])].map(
              (value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ),
            )}
          </select>
        </label>
        <label className="grid flex-1 gap-1 text-sm">
          关键词
          <input
            className="w-full max-w-md rounded-md border px-3 py-2"
            aria-label="搜索 FB 账户"
            placeholder="搜索账户名称或账户 ID"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </label>
      </div>
      {controls}
      {report?.updatedAt && (
        <p className="text-sm text-slate-500">
          显示 {rows.length} / {report.rows.length} 个账户 · 最近更新{' '}
          {new Date(report.updatedAt).toLocaleString('zh-CN')}
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full whitespace-nowrap text-left text-sm">
          <thead>
            <tr>
              {[
                '账户名称 / ID',
                '币种',
                '待付账款',
                '花费上限',
                '已花费',
                '剩余额度',
                '近 3 天日均消耗',
                '预计可投 / 预警',
              ].map((h) => (
                <th
                  className="border-b p-3"
                  key={h}
                  aria-sort={h === '剩余额度' ? 'descending' : undefined}
                >
                  {h}
                  {h === '剩余额度' && ' ↓'}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="border-b p-3">
                  {r.name || '未命名账户'}
                  <div className="text-slate-500">
                    {r.id} · {risks.get(r)?.owner || '未分配'}
                  </div>
                </td>
                {[
                  r.currency || '未返回',
                  money(r.balance, r.currency),
                  r.spend_cap !== null && BigInt(r.spend_cap) === BigInt(0)
                    ? '无上限'
                    : money(r.spend_cap, r.currency),
                  money(r.amount_spent, r.currency),
                  remainingLabel(r),
                ].map((v, i) => (
                  <td className="border-b p-3 tabular-nums" key={i}>
                    {v}
                  </td>
                ))}
                <RiskCells risk={risks.get(r)!} account={r.id} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!busy && !error && !rows.length && (
        <p>
          {query || product || filtered.length
            ? '没有匹配的账户'
            : shared
              ? 'growth 的 Meta 授权未返回广告账户'
              : '当前个人授权未返回广告账户'}
        </p>
      )}
      <p className="text-sm text-slate-500">
        剩余额度按账户花费上限减去已花费计算。Meta 未提供的金额显示为“未返回”。
      </p>
    </section>
  );
}
export default function AccountBalancePage() {
  const [params, setParams] = useSearchParams();
  const fb = params.get('channel') === 'fb';
  const [visited, setVisited] = useState([fb]);
  useEffect(() => {
    setVisited((old) => (old.includes(fb) ? old : [...old, fb]));
  }, [fb]);
  return (
    <>
      <nav
        aria-label="广告平台"
        className="mx-auto flex max-w-6xl gap-2 px-5 pt-6"
      >
        {['TikTok', 'Facebook'].map((name, i) => (
          <Button
            key={name}
            variant={fb === Boolean(i) ? 'default' : 'outline'}
            aria-pressed={fb === Boolean(i)}
            onClick={() => setParams(i ? { channel: 'fb' } : {})}
          >
            {name}
          </Button>
        ))}
      </nav>
      {(fb || visited.includes(true)) && (
        <div hidden={!fb}>
          <FacebookBalances />
        </div>
      )}
      {(!fb || visited.includes(false)) && (
        <div hidden={fb}>
          <TikTokBalancePage />
        </div>
      )}
    </>
  );
}

export function fbRisk(
  r: Extract<Report, { rows: unknown[] }>['rows'][number],
  report: Report | undefined,
  error: string,
) {
  const value = remaining(r);
  const scale = centCurrencies.has(r.currency)
    ? 100
    : wholeCurrencies.has(r.currency)
      ? 1
      : 0;
  return balanceRisk({
    left:
      typeof value === 'bigint' && scale && Number.isSafeInteger(Number(value))
        ? Number(value) / scale
        : null,
    currency: r.currency,
    owner: balanceOwner(r.name),
    trend: scale
      ? r.trend?.map((p) => ({ ...p, value: p.value / scale }))
      : undefined,
    average: scale && r.averageSpend ? r.averageSpend / scale : undefined,
    unlimited: value === '无上限',
    failed: !!error,
    updated: report?.updatedAt,
  });
}
