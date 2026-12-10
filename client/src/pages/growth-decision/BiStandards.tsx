import { useCallback, useEffect, useState } from 'react';
import {
  createBiStandardsReader,
  type StandardsSnapshot,
} from '@/api/bi-standards';
import { useReadRecovery } from '@/components/useReadRecovery';
import { Button } from '@/components/ui/button';

export function useBiStandards(active: boolean) {
  const [reader] = useState(createBiStandardsReader);
  const [snapshot, setSnapshot] = useState<StandardsSnapshot>({
    standards: [],
  });
  const refreshStandards = useCallback(
    async (force = false) => {
      if (!active) return;
      const next = await reader.read(force);
      if (next) setSnapshot(next);
    },
    [active, reader],
  );
  useEffect(() => {
    if (!active) return;
    // Re-entering from the metric library must pick up edits immediately.
    void refreshStandards(true);
    const focus = () => void refreshStandards();
    window.addEventListener('focus', focus);
    return () => {
      window.removeEventListener('focus', focus);
      reader.cancel();
    };
  }, [active, reader, refreshStandards]);
  useReadRecovery(active && snapshot.retryable === true, refreshStandards);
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
  return { standards: snapshot.standards, standardsNotice, refreshStandards };
}
