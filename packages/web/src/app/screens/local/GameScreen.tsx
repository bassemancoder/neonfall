import { translate } from '@/i18n';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { isRecordableGameMode } from '@neonfall/core/engine/modes/capabilities';
import { LOCAL_PLAYER_ID, localMatchConfig, type LocalMatchRequest, type MatchConfig, type MatchReplay, type MatchSnapshot } from '@neonfall/core/game';
import { supportsLocalReplay } from '@neonfall/core/host';
import { dailyMatchRequest, maxTicksFor, runTicketRequestFor, scoreScopeFor, type ControlType, type DailyRankedEntry, type RunTicketGrant } from '@neonfall/core/net';
import { fetchDailyCatalog, fetchDailyLeaderboard, type DailyAttempt } from '@/net/dailyChallenge';
import { requestRunTicket } from '@/net/leaderboard';
import { FinishedMatchSource } from '@/worker/RecordingPlayback';
import { PlayField, type LocalPlaySession, type PlayFieldHandle } from '../../play/PlayField';
import type { InputSettings } from '@/input/settings';
import { humanSeatCount } from '../../play/touchInput';
import { GameStartupOverlay, MatchOverOverlay, PauseOverlay, ResumeCountdown, type ReplayUnavailable } from '../../hud/Overlay';
import { LocalReplayScreen } from '../replay/LocalReplayScreen';
import {
  isBetter,
  loadBest,
  loadSettings,
  recordResult,
  recordRun,
  saveSettings,
  type BestRecord,
} from '../../persistence';
import { rankedAccountAvailable, scoreStatusText, type ScoreRun, type useScoreSubmission } from '../../scores/useScoreSubmission';
import { selectLocalBoard, useMatchStore } from '../../store';
import { useChillRecord } from '../../chill/useChillRecord';
import { useRunLeaderboardEligibility } from '../../scores/LeaderboardIndicator';
import { resultLeaderboardEligibility, type LeaderboardEligibility } from '../../scores/leaderboardEligibility';
import styles from './GameScreen.module.css';
import { selectDailyPersonalEntry } from '../leaderboard/LeaderboardView';
import { dailyModeName } from '../../format';

/** How often a running Daily Marathon re-reads the standings, while the page is visible. */
const RACE_REFRESH_MS = 60_000;

interface GameScreenProps {
  daily?: DailyAttempt;
  scoring: ReturnType<typeof useScoreSubmission>;
  request: LocalMatchRequest;
  onQuit: () => void;
}

export function GameScreen({ request, onQuit, scoring, daily }: GameScreenProps) {
  const [settings, setSettings] = useState(loadSettings);
  const [attempt, setAttempt] = useState(0);
  const [dailyAttempt, setDailyAttempt] = useState(daily);
  const [restartPending, setRestartPending] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const restarting = useRef<AbortController | null>(null);
  useEffect(() => () => restarting.current?.abort(), []);
  const restart = useCallback(() => {
    if (!dailyAttempt) { setAttempt((value) => value + 1); return; }
    if (restarting.current) return;
    const controller = new AbortController();
    restarting.current = controller;
    setRestartPending(true);
    setRestartError(null);
    void fetchDailyCatalog({ signal: controller.signal }).then((catalog) => {
      if (controller.signal.aborted) return;
      const challenge = catalog?.challenges.find((candidate) => candidate.mode === dailyAttempt.challenge.mode);
      if (catalog && challenge) {
        setDailyAttempt({ challenge, serverNow: catalog.serverNow, measuredAt: performance.now() });
        setAttempt((value) => value + 1);
      } else setRestartError('Daily challenges are unavailable.');
      setRestartPending(false);
      restarting.current = null;
    });
  }, [dailyAttempt]);
  const activeRequest = dailyAttempt ? dailyMatchRequest(dailyAttempt.challenge) : request;
  const sessionKey = `${activeRequest.matchMode}-${activeRequest.gameMode}-${activeRequest.playerCount}-${activeRequest.seed}-${dailyAttempt?.challenge.id ?? ''}-${attempt}-${activeRequest.chillLevel ?? ''}`;

  return (
    <GameRound
      key={sessionKey}
      sessionKey={sessionKey}
      request={activeRequest}
      {...(dailyAttempt ? { daily: dailyAttempt } : {})}
      restartPending={restartPending}
      restartError={restartError}
      onQuit={onQuit}
      scoring={scoring}
      settings={settings}
      onSettingsChange={(next) => {
        setSettings(next);
        saveSettings(next);
      }}
      onRestart={restart}
    />
  );
}

interface GameRoundProps extends GameScreenProps {
  sessionKey: string;
  settings: InputSettings;
  onSettingsChange: (settings: InputSettings) => void;
  onRestart: () => void;
  restartPending: boolean;
  restartError: string | null;
}

function GameRound({
  request, onQuit, scoring, daily,
  sessionKey, settings, onSettingsChange, onRestart, restartPending, restartError,
}: GameRoundProps) {
  const handleRef = useRef<PlayFieldHandle | null>(null);
  const [recordConfig, setRecordConfig] = useState<MatchConfig | null>(null);
  const chillResult = useChillRecord(recordConfig, 'local');
  const [best, setBest] = useState<BestRecord | null>(null);
  const [isRecord, setIsRecord] = useState(false);
  const [run, setRun] = useState<ScoreRun | null>(null);
  const [config] = useState(() => localMatchConfig(request));
  const recordLocalReplay = supportsLocalReplay(config);
  const captured = useRef(false);
  const recorded = useRef(false);
  const [localReplay, setLocalReplay] = useState<MatchReplay | null>(null);
  const [replayError, setReplayError] = useState<'limit' | 'missing' | null>(null);
  /** Set once the live game ends: from then on the store may show its replay, not the game itself. */
  const [over, setOver] = useState(false);
  const [terminal, setTerminal] = useState<MatchSnapshot | null>(null);
  const finishedControlType = useRef<ControlType>('unknown');
  const [view, setView] = useState<{ name: 'play' } | { name: 'replay' } | { name: 'results'; visit: number }>({ name: 'play' });
  const resultsVisits = useRef(0);
  const { begin, finish, status } = scoring;
  const ordinary = !daily && request.gameMode !== 'chill' && isRecordableGameMode(request.gameMode);
  const eligible = daily !== undefined || (ordinary && scoreScopeFor(config) !== null);
  const rank = eligible && status.state === 'result' && status.result.accepted ? status.result.rank : null;
  const [closed, setClosed] = useState(false);
  const eligibility = useRunLeaderboardEligibility(config, run, { closed });
  const [dailyBest, setDailyBest] = useState<DailyRankedEntry | null>(null);
  const refreshDailyClock = useRef<(() => void) | null>(null);
  const [ticketFirst] = useState(() => eligible && rankedAccountAvailable() && runTicketRequestFor(config) !== null);
  const [prepared, setPrepared] = useState<{ run: ScoreRun; grant?: RunTicketGrant } | null>(null);
  const [ticketFailed, setTicketFailed] = useState(false);
  const ticketRun = useRef<ScoreRun | null>(null);
  const ticketAttempt = useRef<AbortController | null>(null);

  const finished = useMatchStore((s) => s.finished);
  const local = useMatchStore(selectLocalBoard);
  const primary = useMatchStore((state) => state.boards.find((board) =>
    board.players.some((player) => player.playerId === LOCAL_PLAYER_ID)));
  const scoreBoard = primary;
  const solo = request.playerCount <= 1;

  useEffect(() => {
    if (!ordinary || !solo || !finished || !local || recorded.current ||
      !recordConfig || useMatchStore.getState().matchId !== recordConfig.matchId) return;
    if (local !== selectLocalBoard(useMatchStore.getState())) return;
    recorded.current = true;

    const record: BestRecord = {
      score: local.score,
      lines: local.lines,
      elapsedTicks: local.elapsedTicks,
    };
    const blockGeometry = request.blockGeometry ?? 'planar';
    const previous = loadBest(request.gameMode, blockGeometry);

    setIsRecord(!previous || isBetter(request.gameMode, record, previous));
    setBest(recordResult(request.gameMode, record, blockGeometry));
    recordRun(request.gameMode, { ...record, piecesPlaced: local.piecesPlaced, at: Date.now() }, blockGeometry);
  }, [ordinary, solo, finished, local, request.gameMode, recordConfig]);

  useEffect(() => {
    if (!daily) return;
    let serverNow = daily.serverNow;
    let measuredAt = daily.measuredAt;
    let refreshing: AbortController | null = null;
    const check = () => setClosed((previous) => previous || serverNow + performance.now() - measuredAt >= daily.challenge.endsAt);
    const refresh = () => {
      check();
      refreshing?.abort();
      if (document.hidden) return;
      const controller = new AbortController();
      refreshing = controller;
      void fetchDailyCatalog({ signal: controller.signal }).then((catalog) => {
        if (controller.signal.aborted || !catalog) return;
        serverNow = catalog.serverNow;
        measuredAt = performance.now();
        check();
      });
    };
    refreshDailyClock.current = refresh;
    check();
    const timer = setInterval(check, 1000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      refreshing?.abort();
      refreshDailyClock.current = null;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [daily]);

  useEffect(() => {
    if (!daily || !over || status.state === 'submitting' || status.state === 'verifying' || !run?.account) return;
    const controller = new AbortController();
    const controlType = finishedControlType.current;
    void fetchDailyLeaderboard(daily.challenge.date, daily.challenge.mode, {
      account: run.account, signal: controller.signal,
    }).then((page) => {
      if (!controller.signal.aborted) setDailyBest(selectDailyPersonalEntry(page?.own ?? [], controlType));
    });
    return () => controller.abort();
  }, [daily, over, status, run]);

  // Live eligibility, not the start-time flag, so a revoked account or going Offline ends the race.
  const raceAccount = daily?.challenge.mode === 'marathon' && settings.leaderboardRace && !closed && !finished && !over &&
    run?.ranked && eligibility?.eligible ? run.account : null;
  useEffect(() => {
    if (!daily || !raceAccount) {
      handleRef.current?.setDailyRace(null);
      return;
    }
    let controller: AbortController | null = null;
    const load = () => {
      if (document.hidden) return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      void fetchDailyLeaderboard(daily.challenge.date, daily.challenge.mode, { account: raceAccount, signal: current.signal })
        .then((page) => {
          if (current.signal.aborted || !page) return;
          handleRef.current?.setDailyRace({ entries: page.entries, own: page.own });
        });
    };
    load();
    const timer = setInterval(load, RACE_REFRESH_MS);
    return () => {
      controller?.abort();
      clearInterval(timer);
    };
  }, [daily, raceAccount]);

  useEffect(() => {
    if (!finished || !scoreBoard || !run || captured.current) return;
    if (!useMatchStore.getState().boards.includes(scoreBoard)) return;
    captured.current = true;
    finishedControlType.current = handleRef.current?.controlType(LOCAL_PLAYER_ID) ?? 'unknown';
    setTerminal(handleRef.current?.latestSnapshot() ?? null);
    setOver(true);
    const replay = run.ranked || recordLocalReplay ? handleRef.current?.takeReplay() ?? null : null;
    if (recordLocalReplay) {
      setLocalReplay(replay);
      if (!replay) {
        const limit = handleRef.current?.replayLimitExceeded() === true;
        setReplayError(limit ? 'limit' : 'missing');
        if (!limit) console.error('Completed local game has no replay recording.');
      }
    }
    const scoreReplay = run.ranked && replay && replay.totalTicks <= maxTicksFor(config.gameMode) ? replay : null;
    const own = scoreBoard.players.find((player) => player.playerId === LOCAL_PLAYER_ID);
    finish(run, scoreReplay, {
      score: scoreBoard.score, lines: scoreBoard.lines, elapsedTicks: scoreBoard.elapsedTicks,
      ...(own === undefined ? {} : { ownLines: own.lines, ownPieces: own.piecesPlaced }),
    },
      handleRef.current?.controlType(config.matchMode === 'coop' ? undefined : LOCAL_PLAYER_ID, config.matchMode === 'teamWar') ?? 'unknown');
  }, [finished, scoreBoard, finish, config, run, recordLocalReplay]);

  const requestTicket = useCallback((nextRun: ScoreRun) => {
    ticketAttempt.current?.abort();
    ticketRun.current = nextRun;
    setTicketFailed(false);
    const ticketRequest = runTicketRequestFor(config);
    if (!ticketRequest || !nextRun.ranked || !nextRun.account || !nextRun.permission) {
      setPrepared({ run: nextRun });
      return;
    }
    const controller = new AbortController();
    ticketAttempt.current = controller;
    void requestRunTicket(ticketRequest, { account: nextRun.account, permission: nextRun.permission, signal: controller.signal })
      .then((grant) => {
        if (controller.signal.aborted) return;
        if (grant) setPrepared({ run: nextRun, grant });
        else setTicketFailed(true);
      });
  }, [config]);

  useEffect(() => {
    if (!ticketFirst) return;
    requestTicket(begin(eligible, daily?.challenge));
    return () => ticketAttempt.current?.abort();
  }, [ticketFirst, requestTicket, begin, eligible, daily]);

  const start = useCallback(
    (session: LocalPlaySession) => {
      const nextRun = prepared?.run ?? begin(eligible, daily?.challenge);
      session.configure(settings);
      const seed = session.start(prepared?.grant?.seed === undefined ? request : { ...request, seed: prepared.grant.seed },
        { recordScore: nextRun.ranked, recordLocalReplay });
      setRun(prepared?.grant ? { ...nextRun, ticket: prepared.grant.ticket } : nextRun);
      setRecordConfig(localMatchConfig({ ...request, seed }));
    },
    [request, begin, eligible, settings, daily, recordLocalReplay, prepared],
  );

  const restart = () => {
    if (daily) handleRef.current?.pause();
    onRestart();
  };

  if (ticketFirst && !prepared) {
    const retry = () => { if (ticketRun.current) requestTicket(ticketRun.current); };
    const playUnranked = () => {
      if (ticketRun.current) setPrepared({ run: { ...ticketRun.current, ranked: false, startUnavailable: true } });
    };
    return (
      <div className={styles.screen}>
        <GameStartupOverlay key={ticketFailed ? 'ticket' : 'waiting'} error={null} onRetry={retry} onQuit={onQuit}
          {...(ticketFailed ? { onPlayUnranked: playUnranked } : {})} />
      </div>
    );
  }

  const results = (focusReplay: boolean) => (
    <GameRoundResults
      {...(recordLocalReplay ? {
        onWatchReplay: localReplay ? () => setView({ name: 'replay' }) : null,
        replayError,
      } : {})}
      focusReplay={focusReplay}
      request={request}
      eligibility={eligibility}
      {...(daily ? { daily } : {})}
      dailyBest={dailyBest}
      matchMode={config.matchMode}
      scoreScope={scoreScopeFor(config)}
      chillResult={chillResult}
      best={best}
      isRecord={isRecord}
      rank={rank}
      status={status}
      restartPending={restartPending}
      restartError={restartError}
      onRestart={restart}
      onQuit={onQuit}
    />
  );

  // The live session is gone by now, so its persistence effects never see the replay's snapshots.
  if (view.name === 'replay' && localReplay) {
    const back = () => setView({ name: 'results', visit: ++resultsVisits.current });
    return <LocalReplayScreen replay={localReplay} onBack={back} />;
  }

  // Back from a replay: the finished boards again, under the same results.
  if (view.name === 'results' && terminal && localReplay) {
    const finalBoards = terminal;
    const replayConfig = localReplay.config;
    return (
      <PlayField
        sessionKey={`${sessionKey}-results-${view.visit}`}
        settings={settings}
        localSeats={0}
        online={false}
        source={(handlers) => new FinishedMatchSource(finalBoards, handlers)}
        onReady={(session) => {
          session.configure(settings);
          session.beginRemote(replayConfig, null);
        }}
      >
        {results(true)}
      </PlayField>
    );
  }

  return (
    <PlayField
      sessionKey={sessionKey}
      settings={settings}
      localSeats={humanSeatCount(request.playerCount, request.bots)}
      handleRef={handleRef}
      onReady={start}
      onControl={(action) => {
        if (action === 'pause') handleRef.current?.pause();
        else restart();
      }}
    >
      <GameRoundControls
        request={request}
        eligibility={eligibility}
        {...(daily ? { daily } : {})}
        closed={closed}
        race={raceAccount !== null}
        handleRef={handleRef}
        restartPending={restartPending}
        restartError={restartError}
        onRestart={restart}
        onResume={() => {
          refreshDailyClock.current?.();
          handleRef.current?.resume();
        }}
        onQuit={onQuit}
        settings={settings}
        onSettingsChange={onSettingsChange}
      />
      {results(false)}
    </PlayField>
  );
}

type RoundOverlayProps = Pick<GameRoundProps,
  'request' | 'daily' | 'restartPending' | 'restartError' | 'onRestart' | 'onQuit'> & {
  eligibility: LeaderboardEligibility | null;
};

function GameRoundControls({
  request, daily, closed, race, handleRef, restartPending, restartError, eligibility,
  onRestart, onResume, onQuit, settings, onSettingsChange,
}: RoundOverlayProps & Pick<GameRoundProps, 'settings' | 'onSettingsChange'> & {
  closed: boolean;
  race: boolean;
  handleRef: RefObject<PlayFieldHandle | null>;
  onResume: () => void;
}) {
  const paused = useMatchStore((state) => state.paused);
  const countdown = useMatchStore((state) => state.resumeCountdown);
  const starting = useMatchStore((state) => state.starting);
  const gameError = useMatchStore((state) => state.gameError);
  const finished = useMatchStore((state) => state.finished);
  const boards = useMatchStore((state) => state.boards);
  const blocked = starting || gameError || restartPending || restartError;
  const menuVisible = !blocked && !finished && countdown === null;

  return <>
    {blocked && <GameStartupOverlay error={restartError ?? gameError} onRetry={onRestart} onQuit={onQuit} />}
    {menuVisible && !paused && (
      <button type="button" className={styles.control} onClick={() => handleRef.current?.pause()}>
        {translate('Menu')}
      </button>
    )}
    {countdown !== null && !finished && <ResumeCountdown seconds={countdown} />}
    {daily && !finished && !paused && <DailyRunStatus daily={daily} closed={closed} race={race} />}
    {race && <RaceStatus />}
    {menuVisible && paused && (
      <PauseOverlay
        blockGeometry={request.blockGeometry ?? 'planar'}
        {...(request.gameMode === 'architect' ? { architectBoards: boards } : {})}
        eligibility={eligibility}
        solo={request.playerCount <= 1}
        {...(request.gameMode === 'chill' ? { chillLevel: request.chillLevel ?? 1 } : {})}
        {...(daily ? { dailyLabel: `${daily.challenge.date} | ${translate(closed ? 'Closed. Unranked run.' : 'Closes at 00:00 EST')}` } : {})}
        onResume={onResume}
        onQuit={onQuit}
        settings={settings}
        onSettingsChange={(next) => {
          onSettingsChange(next);
          handleRef.current?.configure(next);
        }}
      />
    )}
  </>;
}

function RaceStatus() {
  const announcement = useMatchStore((state) => state.raceAnnouncement);
  return <p className={styles.raceStatus} role="status" data-race-status>{announcement?.text ?? ''}</p>;
}

function DailyRunStatus({ daily, closed, race }: { daily: DailyAttempt; closed: boolean; race: boolean }) {
  const chip = useMatchStore((state) => state.raceChip);
  if (race && chip && !closed) {
    return <p className={`${styles.dailyStatus} ${styles.raceChip}`} data-race-chip>
      <span className={styles.raceRank}>{chip.rank}</span>
      {chip.next && <span className={styles.raceNext}><span className={styles.raceGap}>{chip.gap}</span> {chip.next}</span>}
    </p>;
  }
  return <p className={styles.dailyStatus} role={closed ? 'status' : undefined}>
    {closed ? translate('Daily challenge closed. Unranked run.') : translate('Daily {{mode}} | {{date}}', { mode: dailyModeName(daily.challenge.mode), date: daily.challenge.date })}
  </p>;
}

function GameRoundResults({
  request, daily, dailyBest, matchMode, scoreScope, chillResult,
  best, isRecord, rank, status, restartPending, restartError, onRestart, onQuit, eligibility, onWatchReplay, replayError, focusReplay,
}: RoundOverlayProps & {
  onWatchReplay?: (() => void) | null;
  replayError?: ReplayUnavailable | null;
  focusReplay: boolean;
  dailyBest: DailyRankedEntry | null;
  matchMode: MatchConfig['matchMode'];
  scoreScope: ReturnType<typeof scoreScopeFor>;
  chillResult: ReturnType<typeof useChillRecord>;
  best: BestRecord | null;
  isRecord: boolean;
  rank: number | null;
  status: GameScreenProps['scoring']['status'];
}) {
  const finished = useMatchStore((state) => state.finished);
  const outcome = useMatchStore((state) => state.outcome);
  const boards = useMatchStore((state) => state.boards);
  if (!finished || !outcome || restartPending || restartError) return null;

  return <MatchOverOverlay
    blockGeometry={request.blockGeometry ?? 'planar'}
    {...(request.gameMode === 'architect' ? { architectBoards: boards } : {})}
    {...(onWatchReplay !== undefined ? { onWatchReplay } : {})}
    {...(replayError ? { replayError } : {})}
    focusReplay={focusReplay}
    eligibility={resultLeaderboardEligibility(eligibility, status)}
    {...(request.gameMode === 'chill' ? { chillLevel: request.chillLevel ?? 1, chillResult } : {})}
    {...(daily ? { dailyDate: daily.challenge.date, dailyBest } : {})}
    mode={request.gameMode}
    matchMode={matchMode}
    scoreScope={scoreScope}
    outcome={outcome}
    solo={request.playerCount <= 1}
    best={best}
    isRecord={isRecord}
    rank={rank}
    scoreStatus={request.gameMode === 'chill' ? null : scoreStatusText(status)}
    onRestart={onRestart}
    onQuit={onQuit}
  />;
}
