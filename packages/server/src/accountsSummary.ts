import { errorFields, log } from './log';

/** Logs the registered-account total on an interval, so the dashboard needs no database access of its own. */
export function startAccountsSummary(options: {
  intervalMs: number;
  count: () => Promise<number>;
  /** False on processes that should leave the count to another shard or slot. */
  active: () => boolean;
}): () => void {
  let running = false;
  const report = async (): Promise<void> => {
    if (running || !options.active()) return;
    running = true;
    try {
      log.info('accountsSummary', { accounts: await options.count() });
    } catch (error) {
      log.warn('accountsSummaryFailed', errorFields(error));
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void report(), options.intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
