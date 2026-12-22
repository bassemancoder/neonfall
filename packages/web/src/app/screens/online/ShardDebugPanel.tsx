import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { reportShards, type ShardReport } from '@/net/shards';
import styles from './RemoteSetupScreen.module.css';

/** Developer-only `?shard=<id>` panel, so its text is deliberately not localized. */
export function ShardDebugPanel({ pinned }: { pinned: number }) {
  const [report, setReport] = useState<ShardReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setReport(null);
    setError(null);
    reportShards({ signal: controller.signal }).then(
      (result) => { if (!controller.signal.aborted) setReport(result); },
      (failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); },
    );
    return () => controller.abort();
  }, [run]);

  const auto = report?.ranked[0];
  return (
    <section className={styles.group} aria-label="Shard debug" data-shard-debug>
      <span className={styles.label}>Shard debug</span>
      <p className={styles.help}>New rooms go to shard {pinned} only (?shard={pinned}); no failover.</p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {!report && !error && <p className={styles.help}>Measuring...</p>}
      {report && (
        <table className={styles.shardTable}>
          <thead><tr><th>Shard</th><th>Host</th><th>State</th><th>RTT</th></tr></thead>
          <tbody>
            {report.shards.map(({ shard, state, rtt }) => (
              <tr key={shard.id} data-shard={shard.id}>
                <td>
                  s{shard.id}
                  {shard.id === pinned && <span className={styles.shardTag}>pinned</span>}
                  {shard.id === auto && <span className={styles.shardTag}>auto</span>}
                </td>
                <td>{new URL(shard.url).host}</td>
                <td>{state}{shard.accepting ? '' : ' (draining)'}</td>
                <td>{rtt === null ? '-' : `${Math.round(rtt)}ms`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {report && !report.shards.some(({ shard }) => shard.id === pinned) && (
        <p className={styles.error}>Shard {pinned} is not in the shard map, so room creation will fail.</p>
      )}
      <button type="button" className={`${styles.button} ${styles.rejoin}`} disabled={!report && !error} onClick={() => setRun((value) => value + 1)}>
        <RefreshCw size={16} />Measure again
      </button>
    </section>
  );
}
