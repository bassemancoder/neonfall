import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { inspectShardInstances, type ShardStatusReport } from '@/net/shards';
import { fetchSiteVersion } from '@/net/version';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { formatPing, formatUptime, slotStatusLabel } from './serverStatus';
import styles from './ServerStatusScreen.module.css';

/** Technical page, so its text is deliberately not localized. */
export function ServerStatusScreen({ onBack }: { onBack: () => void }) {
  const menuRef = useMenuNavigation({ id: 'serverStatus', onBack });
  const [report, setReport] = useState<ShardStatusReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [site, setSite] = useState<string | null | undefined>(undefined);
  const current = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setChecking(true);
    setError(null);
    setSite(undefined);
    void fetchSiteVersion().then((version) => { if (current.current === controller) setSite(version); });
    inspectShardInstances({ signal: controller.signal }).then(
      (result) => { if (current.current === controller) setReport(result); },
      (failure: unknown) => {
        if (current.current === controller) setError(failure instanceof Error ? failure.message : String(failure));
      },
    ).finally(() => { if (current.current === controller) setChecking(false); });
  }, []);

  useEffect(() => {
    refresh();
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, [refresh]);

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); onBack(); }
    }}>
      <div className={styles.inner} lang="en" data-server-status>
        <h1 className={styles.title}>Server status</h1>
        <div className={styles.toolbar}>
          <button type="button" className={styles.refresh} aria-busy={checking} onClick={refresh} data-pad-initial>
            <RefreshCw size={16} aria-hidden="true" className={checking ? styles.spinning : undefined} />
            {checking ? 'Checking…' : 'Refresh'}
          </button>
          <span className={styles.checked} aria-live="polite">
            {report ? `Last checked ${new Date(report.checkedAt).toLocaleTimeString('en')}` : checking ? 'Checking servers…' : ''}
          </span>
        </div>
        <p className={styles.versions} data-versions>
          <span>This page: build <span data-page-build>{__APP_VERSION__}</span></span>
          <span>Site: {site === undefined ? '…' : site === null ? 'unavailable' : <>build <span data-site-build>{site}</span></>}</span>
        </p>
        {error && <p className={styles.error} role="alert">{error}</p>}
        {report && (
          <div className={styles.shards} tabIndex={0} data-pad-scroll aria-label="Shards">
            {report.shards.map((shard) => (
              <section key={shard.id} className={styles.shard} data-shard={shard.id} aria-labelledby={`shard-${shard.id}`}>
                <h2 id={`shard-${shard.id}`} className={styles.shardTitle}>
                  Shard {shard.id}
                  {!shard.accepting && <span className={styles.tag}>no new rooms</span>}
                </h2>
                <ul className={styles.slots}>
                  {shard.slots.map((slot) => {
                    const status = slotStatusLabel(slot);
                    return (
                      <li key={slot.url} className={styles.slot} data-slot={slot.instance ?? 'primary'} data-status={status.label}>
                        <div className={styles.slotRow}>
                          <span className={styles.slotName}>{slot.instance ? `Slot ${slot.instance}` : 'Primary'}</span>
                          <span className={`${styles.status} ${styles[status.tone]}`}>{status.label}</span>
                          <span className={styles.ping}>{formatPing(slot.rtt)}</span>
                        </div>
                        <div className={styles.details}>
                          <span>{new URL(slot.url).host}</span>
                          {slot.mapped && <span>in map</span>}
                          {slot.version !== undefined && <span>build {slot.version}</span>}
                          {slot.uptimeSeconds !== undefined && <span data-uptime>up {formatUptime(slot.uptimeSeconds)}</span>}
                          {slot.rooms !== undefined && <span>{slot.rooms} {slot.rooms === 1 ? 'room' : 'rooms'}</span>}
                          {slot.minProtocolVersion !== undefined && <span>protocol {slot.minProtocolVersion}–{slot.protocolVersion}</span>}
                          {slot.accepting !== undefined && <span>{slot.accepting ? 'accepting' : 'not accepting'}</span>}
                          {slot.generation && <span>generation {slot.generation}</span>}
                          {slot.successor && <span>successor slot {slot.successor.instance}</span>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </MenuScreen>
  );
}
