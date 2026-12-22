import { translate } from '@/i18n';
import { useEffect, useState } from 'react';
import { Trophy } from 'lucide-react';
import type { TournamentCatalog } from '@neonfall/core/net';
import { fetchTournamentCatalog } from '@/net/tournaments';
import { entrySummary } from '../tournament/tournamentText';
import styles from './TitleScreen.module.css';

const REFRESH_MS = 60_000;

/** Offline, the entry stays in place but disabled, like Daily Challenge, and fetches nothing. */
export function OfflineTournamentEntry() {
  return (
    <button type="button" className={styles.mode} data-tournament-entry disabled>
      <span className={styles.modeName}><Trophy size={18} aria-hidden="true" />{' '}{translate('Tournament')}</span>
    </button>
  );
}

/** Counts down to the next tournament locally and refreshes live details from the catalog. */
export function TournamentEntry({ onOpen, signal }: { onOpen: () => void; signal: AbortSignal }) {
  const [catalog, setCatalog] = useState<TournamentCatalog | null>(null);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = async () => {
      if (document.hidden || controller.signal.aborted) return;
      const next = await fetchTournamentCatalog({ signal: AbortSignal.any([controller.signal, signal]) });
      if (controller.signal.aborted) return;
      if (next) {
        setCatalog(next);
        setOffset(next.serverNow - Date.now());
      }
      timer = setTimeout(() => { void update(); }, REFRESH_MS);
    };
    const onVisible = () => { if (!document.hidden) void update(); };
    document.addEventListener('visibilitychange', onVisible);
    void update();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [signal]);

  const summary = entrySummary(catalog, now + offset);
  return (
    <button type="button" className={styles.mode} data-tournament-entry data-live={summary.live || undefined} onClick={onOpen}>
      <span className={styles.modeName}><Trophy size={18} aria-hidden="true" />{' '}{translate('Tournament')}</span>
      <span className={styles.modeBlurb} data-tournament-summary>{summary.text}</span>
    </button>
  );
}
