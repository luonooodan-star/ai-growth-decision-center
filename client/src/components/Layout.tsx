import {
  Activity,
  Database,
  FlaskConical,
  Gauge,
  Sparkles,
  SlidersHorizontal,
  ChartNoAxesCombined,
} from 'lucide-react';
import {
  NavLink,
  Outlet,
  Navigate,
  useLocation,
  useMatch,
} from 'react-router-dom';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import axios from 'axios';
import { isCenterSessionError } from '@shared/center-session-error';
import { temporaryReadError } from '@/api/bi-standards';
import { BiStandardsProvider } from '@/pages/growth-decision/BiStandards';
import { useReadRecovery } from './useReadRecovery';
import TikTokBalanceAlert from './TikTokBalanceAlert';
import { AuthorizationContext, type Connections } from './AuthorizationContext';

const PaidGrowthPage = lazy(
  () => import('../pages/growth-decision/PaidGrowthPage'),
);
const pageLoading = (
  <p role="status" className="p-6 text-sm text-slate-500">
    正在加载页面…
  </p>
);

const Layout = () => {
  const location = useLocation();
  const paidActive = !!useMatch('/data');
  const [openedPaid, setOpenedPaid] = useState(false);
  useEffect(() => {
    if (paidActive) setOpenedPaid(true);
  }, [paidActive]);
  const [paidScope, setPaidScope] = useState('');
  const [username, setUsername] = useState('');
  const [authError, setAuthError] = useState('');
  const [connection, setConnection] = useState<
    Omit<Connections, 'username' | 'refresh' | 'checking'>
  >({ dorisConfigured: false, meta: 'checking' });
  const inFlight = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(true);
  const [retryable, setRetryable] = useState(false);
  const lastCheck = useRef(0);
  const identity = useRef('');
  const logout = async () => {
    try {
      await axios.post('/api/center/logout');
      try {
        localStorage.setItem('center-session-changed', String(Date.now()));
      } catch {
        /* private browsing */
      }
      window.location.replace('/login');
    } catch {
      setAuthError('注销失败，请重试；当前身份未切换');
    }
  };
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'center-session-changed') window.location.reload();
    };
    const interceptor = axios.interceptors.response.use(
      (response) => response,
      (error) => {
        if (isCenterSessionError(error.response?.status, error.response?.data))
          window.location.replace('/login');
        return Promise.reject(error);
      },
    );
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      axios.interceptors.response.eject(interceptor);
    };
  }, []);
  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    inFlight.current = controller;
    lastCheck.current = Date.now();
    setChecking(true);
    let stage: 'center' | 'bridge' = 'center';
    try {
      const { data } = await axios.get('/api/center/me', {
        timeout: 10000,
        signal,
      });
      if (signal.aborted) return;
      setAuthError('');
      if (identity.current && identity.current !== data.username) {
        window.location.reload();
        return;
      }
      identity.current = data.username;
      if (data.sessionId)
        axios.defaults.headers.common['X-Center-Session'] = data.sessionId;
      setUsername(data.username || '');
      setPaidScope(
        JSON.stringify([
          data.username,
          data.sessionId,
          data.role,
          data.doris?.revision,
        ]),
      );
      setConnection((old) => ({
        ...old,
        role: data.role === 'designer' ? 'designer' : 'operator',
        dorisConfigured: data.doris?.configured === true,
      }));
      if (data.role === 'designer') {
        setRetryable(false);
        setConnection((old) => ({
          ...old,
          meta: 'unavailable',
          ownerId: undefined,
          reason: undefined,
          diagnostic: undefined,
        }));
        return;
      }
      stage = 'bridge';
      const result = await axios.get(
        '/api/growth-decision/adjustments/authorization-status',
        { timeout: 50000, signal },
      );
      if (signal.aborted) return;
      setRetryable(
        result.data.status === 'unavailable' &&
          [
            'BRIDGE_TIMEOUT',
            'BRIDGE_UNREACHABLE',
            'UPLOADER_ERROR',
            'META_RATE_LIMIT',
            'META_TIMEOUT',
            'META_NETWORK',
            'META_UPSTREAM',
          ].includes(result.data.diagnostic),
      );
      setConnection((old) => ({
        ...old,
        meta:
          result.data.status === 'authorized'
            ? 'authorized'
            : result.data.status === 'unauthorized'
              ? 'unauthorized'
              : 'unavailable',
        ownerId: result.data.ownerId,
        checkedAt: result.data.checkedAt,
        diagnostic: result.data.diagnostic,
        reason: result.data.reason,
      }));
    } catch (error) {
      if (signal.aborted) return;
      const transient = temporaryReadError(error);
      setRetryable(transient);
      const reason =
        stage === 'center'
          ? '决策中心身份检查未完成'
          : 'Meta 桥接状态请求未完成';
      setConnection((old) => ({
        ...old,
        meta: 'unavailable',
        ownerId: undefined,
        checkedAt: new Date().toISOString(),
        diagnostic:
          stage === 'center'
            ? 'CENTER_REQUEST_FAILED'
            : 'BRIDGE_STATUS_REQUEST_FAILED',
        reason:
          reason + (transient ? '，连接恢复后会自动复检。' : '，请重新检测。'),
      }));
      setAuthError(transient ? '' : reason + '，请进入授权页面重新检测。');
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setChecking(false);
      }
    }
  }, []);
  useEffect(() => {
    void refresh();
    // Window switches must not compete with the table's Meta reads. Explicit
    // rechecks on the authorization page still call refresh immediately.
    const onFocus = () => {
      if (
        !document.hidden &&
        navigator.onLine !== false &&
        Date.now() - lastCheck.current >= 60000
      )
        void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [refresh]);
  useReadRecovery(retryable, refresh);
  const navClass = ({ isActive }: { isActive: boolean }): string =>
    `flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium ${
      isActive ? 'bg-white text-slate-950 shadow-sm' : 'text-slate-500'
    }`;

  return (
    <AuthorizationContext.Provider
      value={{ ...connection, username, checking, refresh }}
    >
      <div className="min-h-screen bg-slate-50 text-foreground">
        <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/95 backdrop-blur">
          <div className="mx-auto flex max-w-[1540px] flex-wrap items-center justify-between gap-3 px-5 py-3 lg:px-8">
            <div className="flex items-center gap-3">
              <div className="flex size-9 items-center justify-center rounded-xl bg-slate-950 text-white shadow-sm">
                <Sparkles className="size-4" />
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-950">
                  AI 增长决策中心
                </p>
                <p className="text-xs text-slate-500">
                  Growth decision workspace
                </p>
              </div>
            </div>
            <nav className="order-last flex w-full items-center gap-1 overflow-x-auto whitespace-nowrap rounded-xl bg-slate-100 p-1 md:order-none md:w-auto">
              <NavLink to="/data" className={navClass}>
                <Database className="size-3.5" />
                投放数据
              </NavLink>
              {username && connection.role !== 'designer' && (
                <>
                  <NavLink to="/balances" className={navClass}>
                    账户余额
                  </NavLink>
                  <NavLink to="/roas" className={navClass}>
                    <ChartNoAxesCombined className="size-3.5" />
                    ROAS数据查看
                  </NavLink>
                  <NavLink to="/" className={navClass} end>
                    <Activity className="size-3.5" />
                    产品中心
                  </NavLink>
                  <NavLink to="/adjustments" className={navClass}>
                    <SlidersHorizontal className="size-3.5" />
                    广告调整
                  </NavLink>
                  <NavLink to="/operations" className={navClass}>
                    <Activity className="size-3.5" />
                    操作复盘
                  </NavLink>
                  <NavLink to="/analysis" className={navClass}>
                    <ChartNoAxesCombined className="size-4" />
                    分析中心
                  </NavLink>
                  <NavLink to="/metrics" className={navClass}>
                    <Gauge className="size-3.5" />
                    指标库
                  </NavLink>
                  <NavLink to="/skills" className={navClass}>
                    <FlaskConical className="size-3.5" />
                    Skill 迭代
                  </NavLink>
                </>
              )}
            </nav>
            <div className="text-right">
              <p className="text-xs font-medium text-slate-800">当前用户</p>
              <p className="text-[11px] text-slate-500">
                {username || '身份待确认'}
              </p>
              <div className="mt-1 flex justify-end gap-3 text-xs text-blue-600">
                <button type="button" onClick={() => void logout()}>
                  切换账户
                </button>
                <button type="button" onClick={() => void logout()}>
                  退出登录
                </button>
              </div>
              <NavLink
                to="/authorization"
                className={`mt-1 inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${(connection.role === 'designer' ? connection.dorisConfigured : connection.meta === 'authorized') ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-800'}`}
              >
                {connection.role === 'designer' ? (
                  connection.dorisConfigured ? (
                    'Doris · 已配置'
                  ) : (
                    'Doris · 待配置'
                  )
                ) : (
                  <>
                    {connection.diagnostic === 'CENTER_REQUEST_FAILED'
                      ? '决策中心'
                      : 'Meta 桥接'}{' '}
                    ·{' '}
                    {connection.meta === 'checking'
                      ? '检测中'
                      : connection.meta === 'authorized'
                        ? '已授权'
                        : connection.meta === 'unauthorized'
                          ? '待授权'
                          : retryable
                            ? '等待复检'
                            : '检测未完成'}
                    {username &&
                      !connection.dorisConfigured &&
                      ' · Doris 待配置'}
                  </>
                )}
              </NavLink>
              {authError && (
                <p className="max-w-64 text-xs text-red-600">{authError}</p>
              )}
            </div>
          </div>
        </header>
        {username && connection.role === 'operator' && (
          <TikTokBalanceAlert key={username} username={username} />
        )}
        <main>
          {!username ? (
            <p className="p-6 text-sm text-slate-500">正在确认访问权限…</p>
          ) : connection.role === 'designer' &&
            !paidActive &&
            location.pathname !== '/authorization' ? (
            <Navigate to="/data" replace />
          ) : (
            <BiStandardsProvider key={paidScope}>
              {(paidActive || openedPaid) && (
                <div hidden={!paidActive}>
                  <Suspense fallback={pageLoading}>
                    <PaidGrowthPage key={paidScope} active={paidActive} />
                  </Suspense>
                </div>
              )}
              {!paidActive && (
                <Suspense fallback={pageLoading}>
                  <Outlet key={paidScope} />
                </Suspense>
              )}
            </BiStandardsProvider>
          )}
        </main>
      </div>
    </AuthorizationContext.Provider>
  );
};

export default Layout;
