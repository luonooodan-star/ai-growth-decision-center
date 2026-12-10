import { useEffect } from 'react';

/** Retry only a failed read. Foreground work and account changes own their own cancellation. */
export function useReadRecovery(enabled: boolean, retry: () => Promise<void>) {
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let running = false;
    let delay = 10000;
    let timer: number | undefined;
    const visible = () => !document.hidden && navigator.onLine !== false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!stopped && visible()) timer = window.setTimeout(run, delay);
    };
    async function run() {
      if (stopped || running || !visible()) return;
      running = true;
      window.clearTimeout(timer);
      try {
        await retry();
      } finally {
        running = false;
        delay = Math.min(delay * 2, 120000);
        schedule();
      }
    }
    const resume = () => {
      if (visible()) void run();
      else window.clearTimeout(timer);
    };
    schedule();
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, retry]);
}
