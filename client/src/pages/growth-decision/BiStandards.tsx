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

export function BiStandardsProvider({ children }: { children: ReactNode }) {
  const [catalogs] = useState(createCatalogs);
  const [reader] = useState(createBiStandardsReader);
  const [snapshot, setSnapshot] = useState<StandardsSnapshot>({
    standards: [],
  });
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
