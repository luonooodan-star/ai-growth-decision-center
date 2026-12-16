import { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import {
  readStored,
  saveStored,
  useWorkspaceScope,
} from '@/components/WorkspaceTasks';
import { useAuthorization } from '@/components/AuthorizationContext';
import { useStandardsCatalog } from './BiStandards';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from '@/components/ui/dialog';
import { useMessages } from '@/components/WorkspaceTasks';
import axios from 'axios';

type Item = { title: string; path: string; warning?: string };
export function indexItems(scope: string, source: string, items: Item[]) {
  if (!scope) return;
  const key = 'desk:' + scope;
  const previous = readStored<Record<string, Item[]>>(
    'sessionStorage',
    key,
    {},
  );
  saveStored('sessionStorage', key, {
    ...previous,
    [source]: items.slice(0, 800),
  });
  window.dispatchEvent(new Event('desk-index'));
}
export function DeskTools() {
  const scope = useWorkspaceScope(),
    { username, reason } = useAuthorization();
  const { snapshot } = useStandardsCatalog();
  const [q, setQ] = useState(''),
    [alerts, setAlerts] = useState(false);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState<Item[]>([]);
  function show(messages: boolean) {
    setOpen(true);
    setAlerts(messages);
    setQ('');
    dialog.current?.showModal();
  }
  useEffect(() => {
    const read = () =>
      setIndex(
        Object.values(
          readStored<Record<string, Item[]>>(
            'sessionStorage',
            'desk:' + scope,
            {},
          ),
        ).flat(),
      );
    function key(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        show(false);
      }
    }
    read();
    window.addEventListener('desk-index', read);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('desk-index', read);
      window.removeEventListener('keydown', key);
    };
  }, [scope]);
  const links = [
    ['今日工作台', '/desk'],
    ['投放数据', '/data'],
    ['账户余额', '/balances'],
    ['ROAS 数据查看', '/roas'],
    ['产品中心', '/'],
    ['广告调整', '/adjustments'],
    ['操作复盘', '/operations'],
    ['分析中心', '/analysis'],
    ['指标库', '/metrics'],
    ['Skill 迭代', '/skills'],
    ['授权与连接', '/authorization'],
    ...(username === 'growth' ? [['系统健康', '/desk#health']] : []),
  ].map(([title, path]) => ({ title, path }));
  const jobs = useMessages();
  const warnings = index.filter((i) => i.warning);
  for (const j of jobs)
    if (j.status !== '运行中')
      warnings.push({
        title: j.title + ' · ' + j.status,
        path: j.path,
        warning: j.detail,
      });
  if (reason)
    warnings.push({ title: '连接', path: '/authorization', warning: reason });
  if (snapshot.warning)
    warnings.push({
      title: '指标标准',
      path: '/data',
      warning: snapshot.warning,
    });
  const list: Item[] = alerts ? warnings : [...links, ...index];
  return (
    <>
      <button onClick={() => show(false)} className="text-xs text-blue-700">
        搜索 ⌘K
      </button>
      <button
        onClick={() => show(true)}
        className={
          warnings.length ? 'text-xs text-amber-700' : 'text-xs text-blue-700'
        }
      >
        消息 {warnings.length || ''}
      </button>
      <dialog
        ref={dialog}
        onClose={() => setOpen(false)}
        className="w-[min(560px,94vw)] rounded-2xl border p-5 text-left shadow-xl backdrop:bg-slate-900/30"
      >
        <div className="mb-3 flex justify-between font-semibold">
          {alerts ? '消息中心 · 最近读取' : '全局搜索'}
          <button onClick={() => dialog.current?.close()}>关闭</button>
        </div>
        <input
          aria-label="全局搜索"
          className="w-full rounded-lg border p-2 text-sm"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索页面、已查看的产品、系列、素材或账户 ID"
        />
        <div className="mt-2 max-h-[50vh] overflow-auto text-sm">
          {!list.length && <p>暂无消息</p>}
          {open &&
            list
              .filter((i) => i.title.toLowerCase().includes(q.toLowerCase()))
              .slice(0, 60)
              .map((i, n) => (
                <Link
                  key={n}
                  className="block break-words rounded-lg p-2 hover:bg-blue-50"
                  to={i.path}
                  onClick={() => dialog.current?.close()}
                >
                  {i.title}
                  <div className="text-xs text-amber-700">{i.warning}</div>
                </Link>
              ))}
        </div>
        <p className="mt-2 text-xs text-slate-500">
          仅检索本次会话最近载入的结果。查询进度、失败重试见「数据任务」。
        </p>
      </dialog>
    </>
  );
}

type Health = Record<string, number>;
export function SystemHealth() {
  const [h, setH] = useState<Health>(),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false),
    [preview, setPreview] = useState(false);
  const { dorisConfigured, meta, refresh } = useAuthorization();
  const { snapshot, refresh: standards } = useStandardsCatalog();
  async function check() {
    try {
      setH(
        (await axios.get('/api/growth-decision/bi/health', { timeout: 5000 }))
          .data,
      );
    } catch {
      setH(undefined);
    }
  }
  useEffect(() => {
    void check();
    void standards();
    if (location.hash === '#health')
      document.getElementById('health')?.scrollIntoView();
  }, []);
  async function storage(mode: string) {
    setBusy(true);
    setPreview(false);
    try {
      const r = await axios.post(
        '/api/growth-decision/bi/maintenance',
        {},
        { headers: { 'X-Storage-Action': mode }, timeout: 95000 },
      );
      setStatus(r.data.report || '没有匹配的数据库');
      setPreview(mode === 'preview');
      void check();
    } catch {
      setStatus('维护未完成，请检查服务日志。');
    } finally {
      setBusy(false);
    }
  }
  const stamp = (n: number) =>
    n
      ? new Date(n).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
      : '暂无';
  return (
    <section
      id="health"
      className="scroll-mt-36 space-y-3 rounded-2xl border bg-white p-5 text-sm"
    >
      <div className="flex flex-wrap items-center gap-3">
        <b>系统健康 · growth</b>
        <Button
          variant="outline"
          onClick={() => {
            void check();
            refresh();
            void standards(true);
          }}
        >
          重新检测
        </Button>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => void storage('preview')}
        >
          预览磁盘与缓存
        </Button>
        {preview && (
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="outline" disabled={busy}>
                清理过期缓存
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogTitle>清理过期缓存？</DialogTitle>
              <DialogDescription>
                只清理维护脚本判定过期的缓存，涉及公司 Mac
                上各用户数据库，操作无法撤销。
              </DialogDescription>
              <div className="flex justify-end gap-2">
                <DialogClose asChild>
                  <Button variant="outline">取消</Button>
                </DialogClose>
                <DialogClose asChild>
                  <Button onClick={() => void storage('daily')}>
                    确认清理
                  </Button>
                </DialogClose>
              </div>
            </DialogContent>
          </Dialog>
        )}
      </div>
      <p>
        Doris {dorisConfigured ? '已配置' : '待配置'} · Meta{' '}
        {
          {
            checking: '检测中',
            authorized: '已授权',
            unauthorized: '待授权',
            unavailable: '暂不可用',
          }[meta]
        }{' '}
        · 指标标准 {snapshot.warning || stamp(snapshot.updatedAt || 0)}
      </p>
      {h ? (
        <div className="space-y-1 text-slate-600">
          <p>
            运行中 {h.active} · 等待 {h.waiting} · 排队超时 {h.expired} · 合并{' '}
            {h.merged} · 暂缓 {h.paused}
          </p>
          <p>
            数据源调用成功 {h.completed} / 失败 {h.failed} · BI 常规读取命中{' '}
            {h.hits} / 未命中 {h.misses}
          </p>
          <p>
            最近调用返回 {stamp(h.lastSuccess)} · 最近调用异常{' '}
            {stamp(h.lastFailure)} · 服务启动后累计
          </p>
          <p>
            剩余磁盘 {(h.free / 1073741824).toFixed(1)} GB · 最近定时维护尝试{' '}
            {stamp(h.lastMaintenance)}
          </p>
        </div>
      ) : (
        <p>暂无服务监测数据，请重新检测。</p>
      )}
      <pre className="whitespace-pre-wrap text-xs">
        {busy ? '维护中…' : status}
      </pre>
    </section>
  );
}
