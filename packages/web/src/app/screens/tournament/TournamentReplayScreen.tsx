import { translate, translateLabel } from '@/i18n';
import { useEffect, useState } from 'react';
import type { MatchReplay } from '@neonfall/core/game';
import { tournamentMatchReplay, type TournamentReplay } from '@neonfall/core/net';
import { fetchTournamentReplay } from '@/net/tournaments';
import type { ReplayResult } from '@/net/replay';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { ReplayViewer } from '../replay/ReplayViewer';
import styles from '../replay/ReplayScreen.module.css';

export interface TournamentReplaySelection {
  tournamentId: string;
  hostShard: number;
  matchId: string;
  game: number;
}

export function TournamentReplayScreen({ selection, onBack }: { selection: TournamentReplaySelection; onBack: () => void }) {
  const [result, setResult] = useState<ReplayResult<TournamentReplay> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { tournamentId, hostShard, matchId, game } = selection;
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    void fetchTournamentReplay(tournamentId, matchId, game, hostShard, { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setResult(next); });
    return () => controller.abort();
  }, [tournamentId, hostShard, matchId, game, attempt]);

  if (result?.state === 'ready') return <FinalReplayViewer replay={result.replay} onBack={onBack} />;
  return <ReplayLoading state={result?.state ?? 'loading'} onBack={onBack} onRetry={() => setAttempt((value) => value + 1)} />;
}

function ReplayLoading({ state, onBack, onRetry }: {
  state: Exclude<ReplayResult<TournamentReplay>['state'], 'ready'> | 'loading'; onBack: () => void; onRetry: () => void;
}) {
  const menu = useMenuNavigation({ id: 'tournament-replay-loading', onBack });
  const messages = {
    loading: 'Loading replay...', changed: 'Replay unavailable.', unavailable: 'Replay unavailable.',
    error: 'The replay could not be loaded.', cancelled: 'Replay loading cancelled.',
  };
  return <MenuScreen ref={menu} className={styles.loading} onBack={onBack}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onBack(); } }}>
    <h1>{translate('Tournament Replay')}</h1>
    <p role="status">{translateLabel(messages[state])}</p>
    {(state === 'error' || state === 'cancelled') && <button type="button" className={styles.retry} onClick={onRetry}>{translate('Retry')}</button>}
  </MenuScreen>;
}

function FinalReplayViewer({ replay, onBack }: { replay: TournamentReplay; onBack: () => void }) {
  const [recording] = useState<MatchReplay>(() => tournamentMatchReplay(replay));
  const date = replay.tournamentId.split(':')[1]!;
  return <ReplayViewer recording={recording} onBack={onBack}
    title={translate('Final, game {{number}}', { number: replay.game + 1 })}
    label={translate('Tournament replay viewer')}
    playerName={translate('{{first}} against {{second}}', { first: replay.names[0], second: replay.names[1] })}
    playerLabel={translate('Replay players')}
    date={{ value: date, utc: true }} />;
}
