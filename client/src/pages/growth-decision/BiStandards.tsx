import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import {
  createBiStandardsReader,
  standardsInterval,
  type StandardsSnapshot,
} from '@/api/bi-standards';
import type { MetricStandardProduct } from '@shared/metric-signals';
import { Button } from '@/components/ui/button';

import {
  createCatalogReader,
  getBiProductOptions,
  getRoasBuyerChannels,
} from '@/api/paid-growth';

function createCatalogs() {
  return {
    options: createCatalogReader(getBiProductOptions),
    relations: createCatalogReader(getRoasBuyerChannels),
  };
}

const StandardsContext = createContext<{
  catalogs: ReturnType<typeof createCatalogs>;
  snapshot: StandardsSnapshot;
  refresh: (force?: boolean) => Promise<void>;
  publish: (products?: MetricStandardProduct[]) => void;
} | null>(null);

export function BiStandardsProvider({
  children,
  scope,
}: {
  children: ReactNode;
  scope?: string;
}) {
  const [catalogs] = useState(createCatalogs);
  const storageKey = 'standards:' + scope;
  const [initial] = useState(() => {
    let saved: StandardsSnapshot | undefined;
    try {
      const value = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
      if (
        scope &&
        value?.updatedAt &&
        Date.now() - value.updatedAt < 86400000 &&
        Array.isArray(value.standards) &&
        value.standards.every(
          (r: MetricStandardProduct) =>
            r &&
            typeof r.channel === 'string' &&
            Array.isArray(r.metrics) &&
            r.metrics.every((m) => m && typeof m.key === 'string'),
        )
      )
        saved = value;
    } catch {
      /* storage optional */
    }
    return saved;
  });
  const [reader] = useState(() => createBiStandardsReader(initial));
  const [snapshot, setSnapshot] = useState<StandardsSnapshot>(
    initial
      ? {
          ...initial,
          warning: '正在后台校验指标标准，暂用本次会话上次成功读取的标准。',
        }
      : { standards: [] },
  );
  useEffect(() => {
    if (!scope) return;
    try {
      if (snapshot.updatedAt && !snapshot.warning)
        sessionStorage.setItem(storageKey, JSON.stringify(snapshot));
      else if (!snapshot.updatedAt) sessionStorage.removeItem(storageKey);
    } catch {
      /* optional cache */
    }
  }, [snapshot, scope, storageKey]);
  const refresh = useCallback(
    async (force = false) => {
      const next = await reader.read(force);
      if (next) setSnapshot(next);
    },
    [reader],
  );
  const publish = useCallback(
    (products?: MetricStandardProduct[]) => {
      setSnapshot(products ? reader.replace(products) : reader.clear());
    },
    [reader],
  );
  useEffect(() => () => reader.cancel(), [reader]);
  return (
    <StandardsContext.Provider value={{ catalogs, snapshot, refresh, publish }}>
      {children}
    </StandardsContext.Provider>
  );
}

export function useStandardsCatalog() {
  const catalog = useContext(StandardsContext);
  if (!catalog) throw new Error('缺少当前用户的指标上下文');
  return catalog;
}

export function useBiStandards(active: boolean) {
  const {
    catalogs,
    snapshot,
    refresh: refreshStandards,
  } = useStandardsCatalog();
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: number | undefined;
    const check = async () => {
      window.clearTimeout(timer);
      if (document.hidden || navigator.onLine === false) return;
      await refreshStandards();
      if (!stopped) {
        window.clearTimeout(timer);
        timer = window.setTimeout(check, standardsInterval);
      }
    };
    void check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', check);
    };
  }, [active, refreshStandards]);
  const standardsNotice = active && snapshot.warning && (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 p-4 text-sm text-amber-900"
    >
      <span>{snapshot.warning}</span>
      <Button
        variant="outline"
        size="sm"
        onClick={() => void refreshStandards(true)}
      >
        重试读取指标标准
      </Button>
    </div>
  );
  return {
    catalogs,
    standards: snapshot.standards,
    standardsNotice,
    refreshStandards,
  };
}
