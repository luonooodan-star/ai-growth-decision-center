import { useTask } from '@/components/WorkspaceTasks';
import { scheduledBalanceMinute } from '@shared/balance-schedule';
import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { Button } from '@/components/ui/button';

type Report =
  | { configured: false }
  | {
      configured: true;
      summaries?: string[];
      error?: string;
      updatedAt?: string;
      rows: {
        id: string;
        name: string;
        centers?: string[];
        owner?: string;
        assignee?: string;
        detailBalance?: boolean;
        currency: string;
        remaining?: string;
        webBudget?: {
          period: string;
          total: string;
          spent: string;
          remaining: string;
          currency: string;
          updatedAt: string;
        };
        webBudgetError?: string;
        reminder: boolean;
        balance: string | null;
      }[];
    };

function remainingBudget(row: {
  webBudget?: { remaining: string };
  remaining?: string;
}) {
  const raw = row.webBudget?.remaining ?? row.remaining;
  const value = raw?.trim() ? Number(raw.replace(/,/g, '')) : NaN;
  return Number.isFinite(value) ? value : -Infinity;
}

export default function TikTokBalancePage() {
  const [report, setReport] = useState<Report>();
  const [keyword, setKeyword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const refresh = useCallback(async (manual = false) => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      const { data } = await axios.request<Report>({
        method: manual ? 'post' : 'get',
        url: '/api/center/tiktok/balances' + (manual ? '/refresh' : ''),
        signal: request.signal,
        timeout: manual ? 600000 : 10000,
      });
      if (!request.signal.aborted) {
        setReport(data);
        if (manual) window.dispatchEvent(new Event('tiktok-balance-updated'));
        setError(data.configured ? data.error || '' : '');
      }
    } catch (e) {
      if (!request.signal.aborted) {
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
  }, []);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden && scheduledBalanceMinute() !== null) void refresh();
    }, 60000);
    return () => {
      window.clearInterval(timer);
      pending.current?.abort();
      pending.current = null;
    };
  }, [refresh]);
  useTask(
    '/balances',
    'TT 余额',
    busy,
    '读取账户余额',
    error ||
      (report?.configured && report.rows.some((r) => r.webBudgetError)
        ? '部分账户未取得网页预算'
        : ''),
    () => pending.current?.abort(),
    () => void refresh(),
  );
  const query = keyword.trim().toLowerCase();
  const matches = report?.configured
    ? report.rows
        .filter(
          (row) =>
            row.id.includes(query) ||
            row.assignee?.includes(query) ||
            row.name.toLowerCase().includes(query) ||
            row.owner?.toLowerCase().includes(query) ||
            row.centers?.some((c) => c.toLowerCase().includes(query)),
        )
        .sort((a, b) => remainingBudget(b) - remainingBudget(a))
    : [];
  return (
    <section className="mx-auto max-w-6xl space-y-5 px-5 py-8">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">TikTok 账户余额</h1>
          <p className="mt-2 text-sm text-slate-500">
            每日北京时间 10:00 和 18:00 自动刷新。启用 Payment Portfolio
            的账户可能共用同一余额。
          </p>
        </div>
        <Button
          variant="outline"
          onClick={() => void refresh(true)}
          disabled={busy}
        >
          {busy ? '查询中…' : '刷新余额'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      {report?.configured === false && (
        <div className="rounded-xl border bg-white p-5">
          共享上传 Access-Token 尚未配置。请在公司 Mac 的决策中心仓库运行{' '}
          <code>python3 scripts/company-mac/setup-tiktok-balance.py</code>
          ，录入上传工具的 Token 后刷新。
        </div>
      )}
      {report?.configured && (
        <div className="overflow-x-auto rounded-xl border bg-white">
          <input
            aria-label="筛选账户"
            placeholder="输入归属人、账户名称、ID 或 BC"
            className="m-3 w-72 rounded-md border p-2 text-sm"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <p className="border-b px-4 py-3 text-sm text-slate-500">
            {matches.length} / {report.rows.length} 个账户 · 最近更新
            {report.updatedAt
              ? new Date(report.updatedAt).toLocaleString('zh-CN')
              : '尚无成功抓取'}
          </p>
          {report.summaries?.map((summary, i) => (
            <p className="px-4 py-1 text-sm" key={i}>
              {summary}
            </p>
          ))}
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50">
              <tr>
                {[
                  '可见 BC',
                  '所属 BC',
                  '归属人',
                  '广告账户',
                  '账户 ID',
                  '币种',
                  '余额',
                  '账户剩余预算',
                ].map((h) => (
                  <th
                    key={h}
                    className="p-3"
                    aria-sort={h === '账户剩余预算' ? 'descending' : undefined}
                  >
                    {h}
                    {h === '账户剩余预算' && ' ↓'}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {matches.map((row) => (
                <tr key={row.id} className="border-t">
                  <td className="p-3">{row.centers?.join('、') || '—'}</td>
                  <td className="p-3">{row.owner || '—'}</td>
                  <td className="p-3">{row.assignee || '—'}</td>
                  <td className="p-3">{row.name || '—'}</td>
                  <td className="p-3">{row.id}</td>
                  <td className="p-3">{row.currency || '—'}</td>
                  <td className="p-3 tabular-nums">
                    {row.balance ?? '未返回'}{' '}
                    {row.balance !== null && (
                      <small>
                        {row.detailBalance ? '账户详情' : 'BC 可用余额'}
                      </small>
                    )}{' '}
                    {row.reminder && (
                      <span className="ml-2 text-amber-700">需补款</span>
                    )}
                  </td>
                  <td className="p-3 tabular-nums">
                    {row.webBudget ? (
                      <>
                        <strong>
                          {row.webBudget.remaining} {row.webBudget.currency}
                        </strong>
                        <small className="block text-slate-500">
                          {row.webBudgetError ? '上次成功读取' : 'Ads Manager'}{' '}
                          ·{' '}
                          {new Date(row.webBudget.updatedAt).toLocaleString(
                            'zh-CN',
                          )}
                        </small>
                        <small className="block text-slate-500">
                          {row.webBudget.period}预算 {row.webBudget.total} ·
                          已花费 {row.webBudget.spent}
                        </small>
                      </>
                    ) : (
                      (row.remaining ?? '未返回')
                    )}
                    {row.webBudgetError && (
                      <small className="block text-amber-700">
                        {row.webBudgetError}
                      </small>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!matches.length && (
            <p className="p-5 text-sm">
              {query ? '没有匹配的账户。' : '暂无账户余额记录。'}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
