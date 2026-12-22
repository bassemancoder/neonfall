import { translate, translateLabel } from '@/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RemoteMatchClient } from '@/worker/RemoteMatchClient';
import type { RemoteSession } from '@/net/RemoteSession';
import { tournamentNow } from '@/net/tournaments';
import { PlayField, type PlayFieldHandle, type RemotePlaySession } from '../../play/PlayField';
import { LeaveOverlay, MatchOverOverlay, OnlineMenuOverlay, ResumeCountdown, type ReplayUnavailable } from '../../hud/Overlay';
import type { RoundRecording } from '@/net/roundRecording';
import { RoundReplayScreen } from '../replay/LocalReplayScreen';
import { loadSettings, saveSettings } from '../../persistence';
import { selectLocalBoard, useMatchStore } from '../../store';
import type { RemoteRoom, RemoteStarted } from './useRemoteRoom';
import { scoreStatusText } from '../../scores/useScoreSubmission';
import { useChillRecord } from '../../chill/useChillRecord';
import styles from '../local/GameScreen.module.css';
import { TOURNAMENT_START_HOLD_MS, allowsSubstituteBots, scoreScopeFor, type RoomTournament } from '@neonfall/core/net';
import { hostedLeaderboardEligibility, resultLeaderboardEligibility, unranked } from '../../scores/leaderboardEligibility';

interface RemoteGameScreenProps {
  score: RemoteRoom['score'];
  session: RemoteSession;
  started: RemoteStarted;
  onQuit: () => void;
  onReturnToLobby: () => void;
  isHost: boolean;
  connected: boolean;
  maintenance: boolean;
  error: string | null;
  botAssisted: boolean;
  /** The room is showing this round's results, the only time its replay can be watched. */
  results: boolean;
  /** A scheduled tournament match: the server starts each game, so there is no host action. */
  tournament?: RoomTournament;
}

/**
 * The online counterpart to GameScreen. The server owns the simulation, so there is no
 * pause and no restart. Its menu changes local settings without stopping the match.
 */
export function RemoteGameScreen({ session, started, onQuit, onReturnToLobby, isHost, connected, maintenance, error, score, botAssisted, results, tournament }: RemoteGameScreenProps) {
  const matchId = started.config.matchId;
  const [watching, setWatching] = useState<{ matchId: string; recording: RoundRecording } | null>(null);
  const [visit, setVisit] = useState(0);
  const [returned, setReturned] = useState<string | null>(null);
  // The viewer follows the room: once it leaves this round's results, the live game is shown again.
  const viewing = watching !== null && watching.matchId === matchId && results;
  const currentMatchId = useMatchStore((s) => s.matchId);
  const finished = useMatchStore((s) => s.finished) && currentMatchId === started.config.matchId;
  const outcome = useMatchStore((s) => s.outcome);
  const local = useMatchStore(selectLocalBoard);
  const boards = useMatchStore((state) => state.boards);
  const handleRef = useRef<PlayFieldHandle | null>(null);
  const [settings, setSettings] = useState(loadSettings);
  const [menu, setMenu] = useState<'closed' | 'menu' | 'leave'>('closed');
  const status = score?.matchId === started.config.matchId ? score.status : null;
  const eligibility = botAssisted ? unranked('a CPU substitute was used in this round.')
    : connected ? hostedLeaderboardEligibility(started.leaderboardEligibility) : null;
  const chillResult = useChillRecord(started.config, 'online', started.spectator ? null : started.localPlayerId);

  useEffect(() => setMenu('closed'), [started.config.matchId]);

  const nextGameAt = finished && tournament && !tournament.finished ? tournament.nextGameAt : undefined;
  const gameStartsAt = finished ? undefined : tournament?.gameStartsAt;
  const countdownTarget = nextGameAt ?? gameStartsAt;
  const [clock, setClock] = useState(tournamentNow);
  useEffect(() => {
    if (countdownTarget === undefined) return;
    setClock(tournamentNow());
    const timer = setInterval(() => {
      const now = tournamentNow();
      setClock(now);
      if (now >= countdownTarget) clearInterval(timer);
    }, 100);
    return () => clearInterval(timer);
  }, [countdownTarget]);
  const nextGameSeconds = nextGameAt === undefined ? 0 : Math.ceil((nextGameAt - clock) / 1000);
  const startSeconds = gameStartsAt === undefined ? 0 : Math.ceil((gameStartsAt - clock) / 1000);

  useEffect(() => {
    if (gameStartsAt === undefined) return;
    const remaining = gameStartsAt - tournamentNow();
    if (remaining > 0) handleRef.current?.soundHeldStart(remaining, Math.ceil(TOURNAMENT_START_HOLD_MS / 1000));
  }, [gameStartsAt]);

  useEffect(() => {
    if (menu === 'closed' || finished) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Escape' || event.repeat) return;
      event.preventDefault();
      setMenu('closed');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menu, finished]);

  const source = useCallback(
    (handlers: { onSnapshot: Parameters<RemoteSession['setSnapshotHandler']>[0] }) =>
      new RemoteMatchClient(session, started.config.matchId, started.snapshotHz, handlers),
    [session, started.config.matchId, started.snapshotHz],
  );

  const begin = useCallback(
    (match: RemotePlaySession) => {
      match.configure(settings);
      match.beginRemote(started.config, started.spectator ? null : started.localPlayerId);
    },
    [settings, started.config, started.localPlayerId, started.spectator],
  );

  const quit = useCallback(() => onQuit(), [onQuit]);

  if (viewing) {
    return <RoundReplayScreen recording={watching.recording} snapshotHz={started.snapshotHz}
      onBack={() => {
        setWatching(null);
        setReturned(matchId);
        setVisit((value) => value + 1);
      }} />;
  }

  const replay = results ? session.roundRecording(matchId) : null;
  const replayError: ReplayUnavailable | undefined = !results ? undefined
    : replay === 'limit' ? 'memory' : replay === null ? 'unreceived' : undefined;

  return (
    <PlayField
      sessionKey={`${matchId}-${visit}`}
      settings={settings}
      localSeats={started.spectator ? 0 : 1}
      handleRef={handleRef}
      menuOpen={menu !== 'closed'}
      inputAvailable={connected && !maintenance && startSeconds <= 0}
      onControl={() => setMenu('menu')}
      source={source}
      onReady={begin}
    >
      {!finished && menu === 'closed' && (
        <button
          type="button"
          className={styles.control}
          onClick={() => setMenu('menu')}
        >{translate('Menu')}</button>
      )}

      {!finished && startSeconds > 0 && <ResumeCountdown seconds={startSeconds} />}

      {menu === 'menu' && !finished && (
        <OnlineMenuOverlay
          blockGeometry={started.config.blockGeometry ?? 'planar'}
          {...(started.config.gameMode === 'architect' ? { architectBoards: boards } : {})}
          eligibility={eligibility}
          {...(started.config.gameMode === 'chill' ? { chillLevel: started.config.chillLevel ?? 1 } : {})}
          spectator={started.spectator}
          onClose={() => setMenu('closed')}
          onLeave={() => setMenu('leave')}
          settings={settings}
          onSettingsChange={(next) => {
            setSettings(next);
            saveSettings(next);
            handleRef.current?.configure(next);
          }}
        />
      )}

      {menu === 'leave' && !finished && (
        <LeaveOverlay onLeave={quit} onStay={() => setMenu('closed')}
          recovery={started.config.matchMode === 'solo' ? null : started.spectator ? 'spectator' : 'player'}
          substitution={!started.spectator && allowsSubstituteBots(started.config.matchMode)} />
      )}

      {finished && outcome && (
        <MatchOverOverlay
          blockGeometry={started.config.blockGeometry ?? 'planar'}
          {...(started.config.gameMode === 'architect' ? { architectBoards: boards } : {})}
          eligibility={resultLeaderboardEligibility(eligibility, status)}
          {...(started.config.gameMode === 'chill' ? { chillLevel: started.config.chillLevel ?? 1, chillResult } : {})}
          mode={started.config.gameMode}
          matchMode={started.config.matchMode}
          scoreSource="online"
          scoreScope={scoreScopeFor(started.config)}
          outcome={outcome}
          botAssisted={botAssisted}
          solo={false}
          onWatchReplay={replay && replay !== 'limit' ? () => setWatching({ matchId, recording: replay }) : null}
          {...(replayError ? { replayError } : {})}
          focusReplay={returned === matchId}
          best={null}
          isRecord={false}
          scoreStatus={status && started.config.gameMode !== 'chill' ? scoreStatusText(status) : null}
          rank={status?.state === 'result' && status.result.accepted ? status.result.rank : null}
          onRestart={onReturnToLobby}
          restartDisabled={!!tournament || !isHost || !connected}
          restartLabel={tournament ? (tournament.finished ? 'Match over'
            : nextGameSeconds > 0 ? translate('Next game in {{seconds}} s', { seconds: nextGameSeconds }) : 'Next game soon')
            : isHost ? 'Back to lobby' : 'Waiting for host'}
          onQuit={quit}
        />
      )}

      {!finished && !local && <p className={styles.waiting}>{translate('Waiting for the server…')}</p>}
      {(error || maintenance || !connected) && <p className={styles.connectionError} role="status">{error ? translateLabel(error)
        : maintenance ? translate('Updating room server…') : translate('Reconnecting...')}</p>}
    </PlayField>
  );
}
