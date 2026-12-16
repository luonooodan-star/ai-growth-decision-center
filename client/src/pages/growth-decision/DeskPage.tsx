import axios from 'axios';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useAuthorization } from '@/components/AuthorizationContext';
import { useWorkspaceScope } from '@/components/WorkspaceTasks';
import { detect, reconcile, type Desk } from '@shared/desk';
import { biSummaryFromRows } from '@shared/bi-summary';
import { shanghaiDate } from '@shared/paid-comparison';
import { getBiDay, getRoasReport } from '@/api/paid-growth';
import { indexItems, SystemHealth } from './DeskTools';
import { fbRisk, type Report as FB } from './AccountBalancePage';
import { ttRisk, type Report as TT } from './TikTokBalancePage';

const card = 'space-y-3 rounded-2xl border border-slate-200 bg-white p-5';
const field = 'rounded-lg border bg-white p-2 text-sm';
const num = (x?: number | null) =>
  x == null
    ? '—'
    : x.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
const time = (s?: string) =>
  s
    ? new Date(s).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    : '未取得';
const detail = (date: string, appId: string, media: string, buyer: string) =>
  '/data?' +
  new URLSearchParams({
    from: 'roas',
    appId,
    media,
    buyer,
    start: date,
    end: date,
  });
const read = async (date: string, signal: AbortSignal) =>
  (
    await axios.get<Desk>('/api/growth-decision/roas-report/desk', {
      params: { date },
      timeout: 12000,
      signal,
    })
  ).data;
type Notice = { title: string; path: string; warning?: string };
export default function DeskPage() {
  const { username } = useAuthorization(),
    scope = useWorkspaceScope();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const today = shanghaiDate(now);
  const requested = new URLSearchParams(location.search).get('date') || '';
  const [date, setDate] = useState(
      /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(requested) &&
        requested <= today &&
        Number.isFinite(Date.parse(requested)) &&
        shanghaiDate(Date.parse(requested)) === requested
        ? requested
        : today,
    ),
    [product, setProduct] = useState(''),
    [channel, setChannel] = useState(''),
    [buyer, setBuyer] = useState(username === 'growth' ? '' : username);
  const [desk, setDesk] = useState<Desk>(),
    [base, setBase] = useState<Desk>(),
    [balances, setBalances] = useState<Notice[]>([]);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(''),
    [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const prior = shanghaiDate(Date.parse(date) - 86400000);
  async function load(mode = 'cache') {
    request.current?.abort();
    const ac = new AbortController();
    request.current = ac;
    const signal = ac.signal;
    if (mode === 'cache') setRevision((v) => v + 1);
    setBusy('读取本地快照');
    setError('');
    try {
      if (mode === 'fill' || mode === 'force') {
        for (const day of date === today || mode === 'force'
          ? [date]
          : [date, prior]) {
          setBusy('正在读取 ' + day);
          await getBiDay(
            {
              date: day,
              level: 'products',
              levels: 'products,channels,optimizers',
              ...(mode === 'force' && day === date ? { refresh: '1' } : {}),
            },
            signal,
            setBusy,
          );
        }
      }
      if (mode === 'roas')
        await getRoasReport(
          { platform: 'all', start: date, end: date, refresh: true },
          signal,
          setBusy,
        );
      const latest = await read(date, signal);
      if (signal.aborted) return;
      setDesk(latest);
      indexItems(
        scope,
        'series',
        latest.extras.map((r) => ({
          title: r.name + ' · ' + r.id,
          path:
            detail(date, String(r.appId), r.media, '') +
            '&level=campaigns&term=' +
            encodeURIComponent(r.id),
        })),
      );
      setBase(undefined);
      if (date !== today) setBase(await read(prior, signal));
    } catch {
      if (!signal.aborted)
        setError('读取未完成，保留已显示数据。请检查连接后重试。');
    } finally {
      if (!signal.aborted) setBusy('');
    }
  }
  useEffect(() => {
    setProduct('');
    setChannel('');
    setDesk(undefined);
    setBase(undefined);
    void load();
    return () => request.current?.abort();
  }, [date]);
  useEffect(() => {
    if (!revision) return;
    const ac = new AbortController();
    const opts = { signal: ac.signal, timeout: 6000 };
    const reports = [
      axios
        .get<TT>('/api/center/tiktok/balances/snapshot', opts)
        .then(({ data }) =>
          data.configured
            ? data.rows.map((r) => ({
                id: r.id,
                name: r.name,
                risk: ttRisk(r, data, data.error || ''),
              }))
            : [],
        ),
      axios
        .get<FB>('/api/center/facebook/balances/snapshot', opts)
        .then(({ data }) =>
          data.rows.map((r) => ({
            id: r.id,
            name: r.name,
            risk: fbRisk(r, data, data.error || ''),
          })),
        ),
    ];
    void Promise.allSettled(reports).then((results) => {
      if (ac.signal.aborted) return;
      const all: Notice[] = [];
      results.forEach((res, i) => {
        const label = i ? 'FB' : 'TT',
          path = '/balances?from=desk&channel=' + (i ? 'fb' : 'tt');
        if (res.status === 'rejected' || !res.value.length) {
          all.push({
            title: label,
            path,
            warning: '无可用余额快照，请检查授权或刷新',
          });
          return;
        }
        for (const { name, id, risk } of res.value) {
          if (username !== 'growth' && risk.owner !== username) continue;
          all.push({
            title: label + ' · ' + name + ' · ' + id,
            path: path + '&account=' + id,
            warning: ['urgent', 'low', 'stale', 'failed'].includes(risk.level)
              ? risk.label
              : undefined,
          });
        }
      });
      setBalances(all.filter((r) => r.warning));
      for (const label of ['TT', 'FB'])
        indexItems(
          scope,
          label,
          all.filter((n) => n.title.startsWith(label)),
        );
    });
    return () => ac.abort();
  }, [scope, username, revision]);
  const stale =
    desk?.stale ||
    !desk?.updatedAt ||
    !desk.incomeAt ||
    (today === date &&
      now - Math.min(Date.parse(desk.updatedAt), Date.parse(desk.incomeAt)) >
        300000);
  const rows = desk?.rows || [];
  const filtered = rows.filter(
    (r) =>
      (!product || String(r.appId) === product) &&
      (!channel || r.media === channel) &&
      (!buyer || r.buyer === buyer),
  );
  const [byOwner, setByOwner] = useState(false);
  const groups = new Map<string, typeof rows>();
  if (byOwner)
    for (const r of filtered) {
      const k = r.buyer || '';
      const group = groups.get(k) || [];
      group.push(r);
      groups.set(k, group);
    }
  const table = byOwner
    ? [...groups]
        .map(([key, group]) => {
          const v = biSummaryFromRows(group);
          return {
            ...group[0],
            ...v,
            key,
            appName: product ? group[0].appName : '全部产品',
            media: channel || '全部渠道',
            cpi: v.installs && v.spend !== null ? v.spend / v.installs : null,
          };
        })
        .sort((a, b) => (b.spend ?? 0) - (a.spend ?? 0))
    : filtered;
  const summary = biSummaryFromRows(filtered);
  const owners = [...new Set(rows.map((r) => r.buyer || ''))];
  const baseline = new Map(
    (desk?.baseline ?? base?.rows)?.map((r) => [r.key, r] as const),
  );
  const issues: Notice[] =
    desk && !stale
      ? filtered.flatMap((r) =>
          detect(
            r,
            desk.baseline || (base && !base.stale)
              ? baseline.get(r.key)
              : undefined,
          ).map((warning) => ({
            title: r.label,
            warning,
            path: detail(date, String(r.appId), r.media, r.buyer || ''),
          })),
        )
      : [];
  useEffect(() => {
    if (desk) indexItems(scope, 'alerts', issues);
  }, [desk, base, buyer, product, channel, scope, stale]);
  return (
    <div className="mx-auto max-w-[1540px] space-y-4 p-5 text-sm lg:px-8">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="mr-auto text-xl font-semibold">今日工作台</h1>
        <input
          aria-label="工作台日期"
          type="date"
          className={field}
          value={date}
          max={today}
          onChange={(e) => {
            if (e.target.value && e.target.value <= today)
              setDate(e.target.value);
          }}
        />
        <Button variant="outline" disabled={!!busy} onClick={() => void load()}>
          重读缓存
        </Button>
        <Button disabled={!!busy} onClick={() => void load('fill')}>
          补齐投放数据
        </Button>
        {busy && (
          <Button
            variant="outline"
            onClick={() => {
              request.current?.abort();
              setBusy('');
            }}
          >
            停止等待
          </Button>
        )}
      </div>
      <p className="text-xs text-slate-500">
        北京时间 · 消耗 {time(desk?.updatedAt)} · D0 收入 {time(desk?.incomeAt)}{' '}
        · 仅使用全部产品、全部渠道的授权缓存。历史日期补齐时也读取前一天。
      </p>
      {busy && <p role="status">{busy}</p>}
      {(error || (desk && stale)) && (
        <p className="rounded-xl bg-amber-50 p-3 text-amber-900">
          {error ||
            '快照缺失或过期，暂不判断异常和 ROAS。点击「补齐投放数据」更新。'}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <select
          className={field}
          aria-label="工作台产品"
          value={product}
          onChange={(e) => setProduct(e.target.value)}
        >
          <option value="">全部产品</option>
          {[...new Map(rows.map((r) => [r.appId, r.appName]))].map(
            ([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ),
          )}
        </select>
        <select
          className={field}
          aria-label="工作台渠道"
          value={channel}
          onChange={(e) => setChannel(e.target.value)}
        >
          <option value="">全部渠道</option>
          {[...new Set(rows.map((r) => r.media))].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <select
          className={field}
          aria-label="工作台优化师"
          value={buyer}
          onChange={(e) => setBuyer(e.target.value)}
        >
          <option value="">全部优化师</option>
          {[...new Set([...owners, buyer])].filter(Boolean).map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        <Link
          className="p-2 text-blue-700"
          to={detail(date, product, channel, buyer)}
        >
          查看投放明细 →
        </Link>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          ['消耗 ($)', num(summary.spend)],
          ['Adjust 安装', summary.installs ?? '—'],
          [
            'CPI ($)',
            num(
              summary.installs && summary.spend != null
                ? summary.spend / summary.installs
                : null,
            ),
          ],
          ['D0 ROAS (%)', num(stale ? null : summary.d0Roas)],
        ].map(([label, value]) => (
          <div key={label} className={card}>
            <p className="text-slate-500">{label}</p>
            <b className="text-xl tabular-nums">{value}</b>
          </div>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {[issues, balances].map((list, i) => (
          <section key={i} className={card}>
            <b>
              {i ? '当前余额提醒 · 独立于投放筛选' : '投放异常 · ' + date}（
              {list.length}）
            </b>
            <div className="max-h-60 space-y-2 overflow-auto">
              {list.map((n, k) => (
                <Link
                  key={k}
                  className="block rounded-lg bg-amber-50 p-2 text-amber-900"
                  to={n.path}
                >
                  {n.title} · {n.warning} →
                </Link>
              ))}
            </div>
            <p className="text-xs text-slate-500">
              {i
                ? '按账户归属显示，点击进入余额页。'
                : '单组消耗 ≥ $100 且 D0 收入明确为零时提醒。' +
                  (date === today
                    ? desk?.baseline
                      ? '对比昨天同一 10 分钟时间段。'
                      : '暂无昨天同时段快照。'
                    : base && !base.stale
                      ? '对比前一天，检测消耗、ROAS 和 CPI。'
                      : '缺少有效前日快照，暂停环比。')}
            </p>
          </section>
        ))}
      </div>
      <section className={card}>
        <div className="flex items-center justify-between">
          <b>优化师表现 · {byOwner ? '按人合计' : '产品 / 渠道'}</b>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setByOwner((v) => !v)}
          >
            {byOwner ? '查看分组' : '按人合计'}
          </Button>
        </div>
        <div className="max-h-96 overflow-auto">
          <table className="w-full whitespace-nowrap text-right text-sm">
            <thead className="sticky top-0 bg-slate-50">
              <tr>
                {[
                  '优化师',
                  '产品',
                  '渠道',
                  '消耗 ($)',
                  '安装',
                  'CPI ($)',
                  'D0 收入 ($)',
                  'D0 ROAS (%)',
                ].map((t) => (
                  <th className="p-3" key={t}>
                    {t}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.map((r) => (
                <tr key={r.key} className="border-b hover:bg-blue-50">
                  <td className="p-3 text-blue-700">
                    <Link
                      to={detail(
                        date,
                        byOwner ? product : String(r.appId),
                        byOwner ? channel : r.media,
                        r.buyer || '',
                      )}
                    >
                      {r.buyer || '未分配'}
                    </Link>
                  </td>
                  {[
                    r.appName,
                    r.media,
                    num(r.spend),
                    r.installs ?? '—',
                    num(r.cpi),
                    num(r.revenue),
                    num(stale ? null : r.d0Roas),
                  ].map((v, i) => (
                    <td className="p-3 tabular-nums" key={i}>
                      {v}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {!filtered.length && (
            <p className="p-4 text-slate-500">当前条件下没有可用记录。</p>
          )}
        </div>
      </section>
      {date !== today && (
        <section className={card}>
          <div className="flex flex-wrap items-center gap-3">
            <b>历史 D0 对账 · Mellow 全渠道 / 全优化师</b>
            <Button
              variant="outline"
              disabled={!!busy}
              onClick={() => void load('force')}
            >
              重抓当日投放
            </Button>
            <Button
              variant="outline"
              disabled={!!busy}
              onClick={() => void load('roas')}
            >
              重抓当日 ROAS
            </Button>
          </div>
          <p className="text-xs text-slate-500">
            金额顺序为投放 / ROAS。收入按 D0
            与同期群首日累计值核对，时区及归因口径请复核，差异不会自动覆盖数据。
          </p>
          {!desk?.audit.length && <p>尚无该日 ROAS 缓存。</p>}
          {desk?.audit.map((a) => {
            const result = reconcile(rows, a, desk.stale);
            return (
              <p className="rounded-lg bg-slate-50 p-3" key={a.appId}>
                Mellow {a.appId === 3 ? 'iOS' : 'Android'} · {time(a.at)} · 消耗{' '}
                {num(result.spend)} / {num(a.spend)} · 收入{' '}
                {num(result.revenue)} / {num(a.revenue)} · D0 ROAS (%){' '}
                {num(result.paidRoas)} / {num(result.cohortRoas)} · 成熟 D7 (%){' '}
                {num(a.d7)} · <b>{result.status}</b>
              </p>
            );
          })}
        </section>
      )}
      {username === 'growth' && <SystemHealth />}
    </div>
  );
}
