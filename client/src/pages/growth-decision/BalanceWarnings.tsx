import { topUp } from '@shared/desk';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { riskMatches, type Risk } from '@shared/balance-risk';
import { useAuthorization } from '@/components/AuthorizationContext';

export function useWarnings<T>(items: T[], get: (row: T) => Risk) {
  const { username } = useAuthorization();
  const [mode, setMode] = useState('');
  const risks = new Map(items.map((row) => [row, get(row)]));
  const matches = (risk: Risk, filter: string) =>
    riskMatches(risk, filter, username);
  const rows = items.filter((row) => matches(risks.get(row)!, mode));
  const controls = (
    <div className="space-y-2 rounded-xl border bg-white p-4 text-sm">
      <div className="flex flex-wrap gap-2">
        {Object.entries({
          '': '全部',
          urgent: '即将耗尽',
          low: '余额不足',
          failed: '抓取失败',
          stale: '数据过期',
          mine: '我的账户',
          unassigned: '未分配',
        }).map(([key, label]) => (
          <button
            key={key}
            aria-pressed={mode === key}
            onClick={() => setMode(key)}
            className={
              'rounded-lg border px-3 py-1.5 text-xs ' +
              (key === mode
                ? 'border-blue-600 bg-blue-600 text-white'
                : key === 'urgent'
                  ? 'text-red-700'
                  : key === 'low'
                    ? 'text-amber-700'
                    : 'text-slate-600')
            }
          >
            {label} · {items.filter((r) => matches(risks.get(r)!, key)).length}
          </button>
        ))}
      </div>
      <p className="text-xs text-slate-500">
        少于 1 天、额度耗尽或平台提示补款标红，1 至不足 3
        天标黄。暂无日均消耗时，剩余不超过 100 USD 标黄。
      </p>
      <details className="text-xs text-slate-500">
        <summary className="cursor-pointer">估算口径与归属</summary>
        <p className="mt-2">
          使用同一账户约 72 小时的累计花费差额折算日均消耗。余额更新超过 20
          小时、花费重置、无上限或数据不足时不估算。归属优先用已配置人员，其次按账户名称中的
          lzx、jsa、fjx 识别。
        </p>
      </details>
    </div>
  );
  return { rows, controls, risks, reset: () => setMode('') };
}
export function RiskCells({ risk, account }: { risk: Risk; account?: string }) {
  const [target, setTarget] = useState(3);
  const amount =
    risk.days === null ? null : topUp(target, risk.left, risk.average);
  const [period, setPeriod] = useState(30);
  const points = (risk.trend || []).filter(
    (p) => Date.parse(p.date) > Date.now() + 28800000 - period * 86400000,
  );
  const high = Math.max(1, ...points.map((p) => p.value));
  return (
    <>
      <td className="whitespace-nowrap border-b p-3 tabular-nums">
        {risk.days !== null ? risk.average?.toFixed(2) : '—'}
        {(amount !== null || !!risk.trend?.length) && (
          <details className="mt-1 text-xs text-slate-500">
            <summary className="cursor-pointer text-blue-700">
              {amount !== null
                ? '建议补额度 ' + amount.toFixed(2) + ' ' + risk.currency
                : '余额趋势'}
            </summary>
            {amount !== null && (
              <label>
                保障{' '}
                <select
                  value={target}
                  onChange={(e) => setTarget(Number(e.target.value))}
                >
                  {[3, 5, 7].map((d) => (
                    <option key={d}>{d}</option>
                  ))}
                </select>{' '}
                天 · 按日均估算
              </label>
            )}
            <p>
              <select
                aria-label="余额趋势时长"
                value={period}
                onChange={(e) => setPeriod(Number(e.target.value))}
              >
                <option value={7}>近 7 天</option>
                <option value={30}>近 30 天</option>
              </select>{' '}
              · 每日最后一次成功记录
            </p>
            <div className="max-h-44 overflow-auto">
              {points
                .slice()
                .reverse()
                .map((p) => (
                  <div key={p.date} className="flex items-center gap-2">
                    {p.date.slice(5)}
                    <span
                      className="inline-block h-2 rounded bg-blue-400"
                      style={{ width: Math.max(1, (p.value / high) * 80) }}
                    />
                    {p.value.toFixed(2)}
                  </div>
                ))}
            </div>
          </details>
        )}
      </td>
      <td className="whitespace-nowrap border-b p-3">
        <span
          className={
            'rounded-md px-2 py-1 text-xs ' +
            (risk.level === 'urgent'
              ? 'bg-red-50 text-red-700'
              : risk.level === 'low' || risk.level === 'failed'
                ? 'bg-amber-50 text-amber-800'
                : risk.level === 'ok'
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-slate-100 text-slate-600')
          }
        >
          {risk.days !== null
            ? (risk.days > 0 && risk.days < 0.1
                ? '<0.1'
                : risk.days.toFixed(1)) + ' 天 · '
            : ''}
          {risk.label}
        </span>
        {account && (
          <Link
            className="ml-2 text-xs text-blue-700"
            to={'/operations?accountId=' + encodeURIComponent(account)}
          >
            复盘
          </Link>
        )}
      </td>
    </>
  );
}
