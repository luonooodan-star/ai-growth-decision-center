import {
  Suspense,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useOutlet } from 'react-router-dom';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { useAuthorization } from './AuthorizationContext';
import { useStandardsCatalog } from '@/pages/growth-decision/BiStandards';
import axios from 'axios';

type Job = {
  path: string;
  title: string;
  detail: string;
  status: '运行中' | '已完成' | '需检查' | '已停止' | '待恢复';
  at: number;
  stop?: () => void;
  retry?: () => void;
};
export function readStored<T>(
  storage: 'localStorage' | 'sessionStorage',
  key: string,
  fallback: T,
): T {
  try {
    return JSON.parse(window[storage].getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}
export function saveStored(
  storage: 'localStorage' | 'sessionStorage',
  key: string,
  value: unknown,
) {
  try {
    if (value == null) window[storage].removeItem(key);
    else window[storage].setItem(key, JSON.stringify(value));
  } catch {
    /* Storage is optional. */
  }
}
function createTasks(scope: string) {
  const key = 'report-jobs:' + scope;
  const old = readStored<Job[]>('sessionStorage', key, []);
  let jobs: Job[] = Array.isArray(old)
    ? old
        .filter(
          (j) =>
            j &&
            typeof j.path === 'string' &&
            [
              '/data',
              '/data?comparison=1',
              '/roas',
              '/analysis/behavior',
              '/adjustments',
              '/balances',
              '/balances?channel=fb',
            ].includes(j.path) &&
            Date.now() - j.at < 8 * 3600000,
        )
        .map(
          (j) =>
            ({
              ...j,
              status: j.status === '运行中' ? '待恢复' : j.status,
              stop: undefined,
              retry: undefined,
            }) as Job,
        )
    : [];
  const listeners = new Set<() => void>();
  function update(job: Job) {
    jobs = [job, ...jobs.filter((j) => j.path !== job.path)];
    saveStored('sessionStorage', key, jobs);
    listeners.forEach((fn) => fn());
  }
  return {
    scope,
    update,
    get: () => jobs,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
const Tasks = createContext<ReturnType<typeof createTasks> | null>(null);
export function WorkspaceTasks({
  scope,
  children,
}: {
  scope: string;
  children: ReactNode;
}) {
  const [store] = useState(() => createTasks(scope));
  return <Tasks.Provider value={store}>{children}</Tasks.Provider>;
}
export function useWorkspaceScope() {
  return useContext(Tasks)?.scope || '';
}
export function useTask(
  path: string,
  title: string,
  busy: boolean,
  detail: string,
  error: string,
  cancel: () => void,
  retry: () => void,
) {
  const store = useContext(Tasks);
  const latest = useRef({ cancel, retry });
  const running = useRef(false),
    stopped = useRef(false);
  useEffect(() => {
    latest.current = { cancel, retry };
  });
  const stop = () => {
    stopped.current = true;
    latest.current.cancel();
  };
  useEffect(() => {
    if (!store || (!busy && !running.current)) return;
    if (busy && !running.current) stopped.current = false;
    running.current = busy;
    const status = busy
      ? '运行中'
      : stopped.current
        ? '已停止'
        : error
          ? '需检查'
          : '已完成';
    store.update({
      path,
      title,
      status,
      at: Date.now(),
      detail: busy
        ? detail
        : stopped.current
          ? '已停止等待'
          : error || '结果已返回',
      stop: busy ? stop : undefined,
      retry:
        !busy && (!!error || stopped.current)
          ? () => latest.current.retry()
          : undefined,
    });
  }, [store, path, title, busy, detail, error]);
  return stop;
}
export function useMessages() {
  const store = useContext(Tasks)!;
  return useSyncExternalStore(store.subscribe, store.get);
}
export function TaskMenu() {
  const store = useContext(Tasks)!;
  const jobs = useSyncExternalStore(store.subscribe, store.get);
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState('');
  const last = useRef(jobs);
  useEffect(() => {
    const done = jobs.find(
      (j) =>
        j.status !== '运行中' &&
        last.current.some((p) => p.path === j.path && p.status === '运行中'),
    );
    last.current = jobs;
    if (done) setToast(done.title + ' · ' + done.status);
  }, [jobs]);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(''), 4000);
    return () => clearTimeout(id);
  }, [toast]);
  const count = jobs.filter((j) => j.status === '运行中').length;
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger className="text-xs font-medium text-blue-700">
          数据任务
          {count
            ? ' · ' + count
            : jobs.some((j) => j.status === '需检查')
              ? ' · !'
              : ''}
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="max-h-[75vh] w-[min(380px,94vw)] overflow-auto text-sm"
        >
          <strong>数据任务 · {count} 个运行中</strong>
          {!jobs.length && <p className="mt-3 text-slate-500">暂无查询任务</p>}
          {jobs.map((j) => (
            <div key={j.path} className="mt-3 space-y-2 border-t pt-3">
              <div className="flex justify-between">
                <Link
                  className="font-medium text-blue-700"
                  onClick={() => setOpen(false)}
                  to={j.path}
                >
                  {j.title}
                </Link>
                <span
                  className={
                    j.status === '需检查' ? 'text-amber-700' : 'text-slate-600'
                  }
                >
                  {j.status}
                </span>
              </div>
              <p className="line-clamp-3 text-xs text-slate-500">{j.detail}</p>
              <div className="flex gap-3 text-xs text-blue-700">
                <span className="mr-auto text-slate-400">
                  {new Date(j.at).toLocaleTimeString('zh-CN')}
                </span>
                {j.stop && <button onClick={j.stop}>停止等待</button>}
                {j.retry && <button onClick={j.retry}>重试</button>}
                <Link onClick={() => setOpen(false)} to={j.path}>
                  {j.status === '待恢复' ? '返回页面恢复' : '查看页面'}
                </Link>
              </div>
            </div>
          ))}
        </PopoverContent>
      </Popover>
      {toast &&
        createPortal(
          <button
            role="status"
            className="fixed right-5 bottom-5 z-50 rounded-lg bg-slate-900 px-4 py-3 text-sm text-white shadow"
            onClick={() => {
              setOpen(true);
              setToast('');
            }}
          >
            {toast}
          </button>,
          document.body,
        )}
    </>
  );
}
export function ConnectionMenu() {
  const auth = useAuthorization();
  const { snapshot, refresh } = useStandardsCatalog();
  const [doris, setDoris] = useState('未检查');
  const [db, setDb] = useState('未检查'),
    [tt, setTt] = useState('未检查');
  const [open, setOpen] = useState(false);
  const [revision, recheck] = useState(0);
  useEffect(() => {
    if (!open || auth.role === 'designer') return;
    const abort = new AbortController();
    const config = { signal: abort.signal, timeout: 4000 };
    setDb('检查中');
    setDoris('检查中');
    setTt('检查中');
    void axios.get('/api/growth-decision/bi/storage-status', config).then(
      ({ data }) => {
        if (abort.signal.aborted) return;
        setDb(data.ok ? '可读取' : '检查未完成');
        setDoris(
          data.doris
            ? data.doris.status +
                ' · ' +
                new Date(data.doris.at).toLocaleString('zh-CN', {
                  hour12: false,
                })
            : '暂无查询记录',
        );
      },
      (error) => {
        if (abort.signal.aborted) return;
        setDb(
          error.response?.status >= 500 ? '服务端检查失败' : '未收到检查结果',
        );
        setDoris('检查未完成');
      },
    );
    void axios.get('/api/center/tiktok/balances/alert', config).then(
      ({ data }) =>
        setTt(
          data.alert?.message ||
            (data.configured === false
              ? '未配置'
              : data.pending
                ? '正在抓取'
                : '暂无抓取告警'),
        ),
      () => setTt('检查未完成'),
    );
    return () => abort.abort();
  }, [open, auth.role, revision]);
  const checkingIdentity = !auth.username && auth.checking;
  const identityFailed = auth.diagnostic === 'CENTER_REQUEST_FAILED';
  const warning = checkingIdentity
    ? ''
    : identityFailed
      ? '检查决策中心'
      : !auth.dorisConfigured
        ? '检查 Doris 授权'
        : snapshot.warning
          ? '检查指标库'
          : auth.role !== 'designer' &&
              auth.meta !== 'checking' &&
              auth.meta !== 'authorized'
            ? '检查 Meta'
            : '';
  const checking = checkingIdentity || auth.meta === 'checking';
  const services = [
    [
      '决策中心身份',
      checkingIdentity ? '检查中' : identityFailed ? '检查未完成' : '已验证',
    ],
    [
      'Doris 授权',
      checkingIdentity || identityFailed
        ? '待确认'
        : auth.dorisConfigured
          ? '已配置'
          : '待配置',
    ],
    ...(auth.role === 'designer'
      ? []
      : [
          ['本地数据库', db],
          ['最近一次 Doris 查询', doris],
          [
            '指标库',
            snapshot.warning
              ? snapshot.updatedAt
                ? '使用缓存'
                : '读取失败'
              : snapshot.updatedAt
                ? '已读取'
                : '尚未读取',
          ],
          [
            'Meta',
            identityFailed
              ? '待确认'
              : auth.meta === 'authorized'
                ? '已授权'
                : auth.meta === 'checking'
                  ? '检查中'
                  : auth.reason || '待检查',
          ],
          ['TT 余额', tt],
        ]),
  ];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={
          'text-xs ' +
          (warning
            ? 'text-amber-700'
            : checking
              ? 'text-slate-500'
              : 'text-emerald-700')
        }
      >
        {warning || (checking ? '连接检查中' : '连接状态')} ⌄
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(360px,92vw)] text-sm">
        <strong>服务与授权</strong>
        {services.map(([name, status]) => (
          <p key={name} className="mt-3 flex justify-between gap-4">
            <span className="shrink-0">{name}</span>
            <span className="break-all text-right text-slate-600">
              {status}
            </span>
          </p>
        ))}
        <div className="mt-4 flex flex-wrap gap-3 border-t pt-3 text-xs text-blue-700">
          <button
            disabled={auth.checking}
            onClick={() => {
              auth.refresh();
              recheck((v) => v + 1);
            }}
          >
            复检连接
          </button>
          <Link to="/authorization" onClick={() => setOpen(false)}>
            授权设置
          </Link>
          {auth.role !== 'designer' && (
            <>
              <button onClick={() => void refresh(true)}>重读指标</button>
              <Link to="/balances" onClick={() => setOpen(false)}>
                查看 TT
              </Link>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
// Preserve only bounded report routes. Remount the entire set on identity changes.
const retained = ['/roas', '/analysis/behavior', '/balances', '/adjustments'];
export function ReportOutlets({ fallback }: { fallback: ReactNode }) {
  const { pathname } = useLocation();
  const outlet = useOutlet();
  const scroll = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const key = pathname;
    const id = requestAnimationFrame(() =>
      window.scrollTo(0, scroll.current.get(key) ?? 0),
    );
    return () => {
      cancelAnimationFrame(id);
      scroll.current.set(key, window.scrollY);
    };
  }, [pathname]);
  const [pages, setPages] = useState<Record<string, ReactNode>>({});
  useEffect(() => {
    if (retained.includes(pathname))
      setPages((old) => (old[pathname] ? old : { ...old, [pathname]: outlet }));
  }, [outlet, pathname]);
  return (
    <>
      {retained.map((path) =>
        pathname === path || pages[path] ? (
          <div key={path} hidden={pathname !== path}>
            <Suspense fallback={fallback}>
              {pathname === path ? outlet : pages[path]}
            </Suspense>
          </div>
        ) : null,
      )}
      {!retained.includes(pathname) && pathname !== '/data' && (
        <Suspense fallback={fallback}>{outlet}</Suspense>
      )}
    </>
  );
}
