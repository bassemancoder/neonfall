import { translate, translateLabel } from '@/i18n';
import { useEffect, useState } from 'react';
import { localMatchConfig, type MatchReplay } from '@neonfall/core/game';
import { dailyMatchRequest, leaderboardMatchReplay, type DailyReplay, type LeaderboardReplay } from '@neonfall/core/net';
import { fetchDailyReplay } from '@/net/dailyChallenge';
import { fetchLeaderboardReplay, type ReplayResult } from '@/net/replay';
import { MODE_LABELS } from '../../format';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { SCOPE_LABELS, type LeaderboardReplaySelection } from '../leaderboard/LeaderboardScreen';
import { ReplayViewer } from './ReplayViewer';
import styles from './ReplayScreen.module.css';

type PublicReplay = DailyReplay | LeaderboardReplay;

export function ReplayScreen({ selection, onBack }: {
  selection: LeaderboardReplaySelection; onBack: () => void;
}) {
  const [result, setResult] = useState<ReplayResult<PublicReplay> | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    const loading = 'date' in selection
      ? fetchDailyReplay(selection.date, selection.mode, selection.replayId, { signal: controller.signal })
      : fetchLeaderboardReplay(selection.mode, selection.scope, selection.replayId, { signal: controller.signal });
    void loading
      .then((next) => { if (!controller.signal.aborted) setResult(next); });
    return () => controller.abort();
  }, [selection, attempt]);

  if (result?.state === 'ready') return <PublicReplayViewer key={result.replay.replayId} replay={result.replay} onBack={onBack} />;
  return <ReplayLoading state={result?.state ?? 'loading'} daily={'date' in selection}
    onBack={onBack} onRetry={() => setAttempt((value) => value + 1)} />;
}

function ReplayLoading({ state, daily, onBack, onRetry }: {
  state: Exclude<ReplayResult<PublicReplay>['state'], 'ready'> | 'loading'; daily: boolean; onBack: () => void; onRetry: () => void;
}) {
  const menu = useMenuNavigation({ id: 'replay-loading', onBack });
  const messages = {
    loading: 'Loading replay...', changed: 'The leader has changed.', unavailable: 'Replay unavailable.',
    error: 'The replay could not be loaded.', cancelled: 'Replay loading cancelled.',
  };
  return <MenuScreen ref={menu} className={styles.loading} onBack={onBack}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onBack(); } }}>
    <h1>{daily ? translate('Daily Replay') : translate('Leaderboard Replay')}</h1>
    <p role="status">{translateLabel(messages[state])}</p>
    {(state === 'error' || state === 'cancelled') && <button type="button" className={styles.retry} onClick={onRetry}>{translate('Retry')}</button>}
  </MenuScreen>;
}

function PublicReplayViewer({ replay, onBack }: { replay: PublicReplay; onBack: () => void }) {
  const daily = 'challenge' in replay;
  const [recording] = useState<MatchReplay>(() => {
    if (!('challenge' in replay)) return leaderboardMatchReplay(replay);
    const config = localMatchConfig({ ...dailyMatchRequest(replay.challenge), gameConfig: {
      rotationMode: replay.rotationMode, softDropMultiplier: replay.softDropMultiplier,
    } });
    config.boards[0].players[0].name = replay.entry.name;
    return { version: 1, config, frames: replay.frames, totalTicks: replay.totalTicks };
  });
  return <ReplayViewer recording={recording} onBack={onBack}
    title={daily ? translate('Daily {{mode}}', { mode: translateLabel(MODE_LABELS[replay.challenge.mode]) })
      : `${translateLabel(SCOPE_LABELS[replay.scope])} ${translateLabel(MODE_LABELS[replay.gameMode])}`}
    label={daily ? translate('Daily replay viewer') : translate('Leaderboard replay viewer')}
    playerName={replay.entry.name} playerLabel={daily ? translate('Replay player') : translate('Replay score owner')}
    date={{ value: daily ? replay.challenge.date : new Date(replay.entry.createdAt).toISOString().slice(0, 10), utc: !daily }} />;
}
