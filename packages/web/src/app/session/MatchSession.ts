import type { InputAction } from '@neonfall/core/engine/actions';
import { isRecordableGameMode, isRoomGameMode } from '@neonfall/core/engine/modes/capabilities';
import {
  localMatchConfig,
  type BoardEvents,
  type LocalMatchRequest,
  type MatchConfig,
  type MatchReplay,
  type MatchSnapshot,
  type PlayerId,
} from '@neonfall/core/game';
import { dailyDurationTicks, maxTicksFor, parseDailyChallengeId, scoreScopeFor, type ControlType } from '@neonfall/core/net';
import { LOCAL_REPLAY_MAX_FRAMES, LOCAL_REPLAY_MAX_TICKS, supportsLocalReplay, type ReplayPurpose, type ReplaySpeed } from '@neonfall/core/host';
import { onlinePermission } from '@/net/connectivity';
import { MatchInput } from '@/input/MatchInput';
import type { TouchControls, TouchControlGeometry } from '@/input/touch/TouchControls';
import { DEFAULT_INPUT_SETTINGS, gameConfigFrom, type InputSettings } from '@/input/settings';
import { MatchClient } from '@/worker/MatchClient';
import { isReplaySource, type MatchSource, type MatchSourceHandlers } from '@/worker/MatchSource';
import { architectAnnouncement, hudFromMatch, resetMatchHud, useMatchStore } from '../store';
import { publishOwner, publishSnapshot } from '../testing/testHook';
import { MatchPlayback } from './MatchPlayback';
import { MatchPresentation, type RaceStandings } from './MatchPresentation';

const HUD_INTERVAL_MS = 100;

export interface MatchSessionOptions {
  canvas: HTMLCanvasElement;
  settings?: InputSettings;
  /** Supplied for online play; local play defaults to the worker. */
  source?: (handlers: MatchSourceHandlers) => MatchSource;
  onControl?: (action: 'pause' | 'restart') => void;
  touchGeometry?: () => TouchControlGeometry;
}

/**
 * Single-use match boundary. Input, playback and presentation are created for its
 * configuration and disposed together; settings and the online room outlive it.
 */
export class MatchSession {
  private readonly options: MatchSessionOptions;
  private readonly source: MatchSource;
  private settings: InputSettings;
  private input: MatchInput | null = null;
  private playback: MatchPlayback | null = null;
  private presentation: MatchPresentation | null = null;
  private raceStandings: RaceStandings | null = null;
  private snapshot: MatchSnapshot | null = null;
  private matchId: string | null = null;
  private lastHudPush = 0;
  private disposed = false;
  private replayMode = false;
  private replayTotalTicks = 0;
  private replaySeeking = false;
  private resumeAfterSeek = false;
  private recordingLimitExceeded = false;
  private replayAllowed = true;

  constructor(options: MatchSessionOptions) {
    this.options = options;
    this.settings = options.settings ?? DEFAULT_INPUT_SETTINGS;
    const handlers = {
      onSnapshot: this.onSnapshotMessage,
      onReplaySeeked: this.onReplaySeeked,
      onReplayUnavailable: (matchId: string) => {
        if (!this.disposed && !this.replayMode && this.replayAllowed && matchId === this.matchId) this.recordingLimitExceeded = true;
      },
      onPaused: (paused: boolean) => {
        if (this.disposed || this.matchId === null || (this.replaySeeking && !paused)) return;
        useMatchStore.setState({ paused,
          ...(paused && this.snapshot && (this.replayMode || this.snapshot.gameMode === 'architect') &&
            !this.replaySeeking ? hudFromMatch(this.snapshot) : {}),
        });
      },
    };
    this.source = options.source ? options.source(handlers) : new MatchClient({
      ...handlers,
      onError: this.onSourceError,
    });
  }

  get touchControls(): TouchControls {
    if (!this.input) throw new Error('Match input is unavailable before the session starts.');
    return this.input.touchControls;
  }

  get canPause(): boolean {
    return this.source.canPause;
  }

  get isPaused(): boolean {
    return this.playback?.isPaused ?? false;
  }

  get controlType(): ControlType {
    return this.input?.controlType ?? 'unknown';
  }

  controlTypeFor(playerId: PlayerId, team = false): ControlType {
    return this.input?.controlTypeFor(playerId, team) ?? 'unknown';
  }

  start(request: LocalMatchRequest, { recordScore = true, recordLocalReplay = false }: {
    recordScore?: boolean; recordLocalReplay?: boolean;
  } = {}): number {
    const config = localMatchConfig({
      ...request,
      seed: request.seed || (randomSeed() + (request.playerCount <= 1 && request.gameMode === 'marathon' ? 1 : 0)),
      gameConfig: gameConfigFrom(this.settings),
    });
    this.begin(config);
    const daily = parseDailyChallengeId(config.dailyChallengeId);
    const dailyRecordable = daily !== null && daily.mode === config.gameMode && config.matchMode === 'solo' &&
      config.maxDurationTicks === (daily.mode === 'marathon' ? dailyDurationTicks('marathon') : undefined);
    if (!this.replayAllowed) this.source.start(config);
    else if (recordLocalReplay && supportsLocalReplay(config)) {
      this.source.start(config, LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES);
    } else if (recordScore && onlinePermission() && (dailyRecordable || scoreScopeFor(config) !== null)) this.source.start(config, maxTicksFor(config.gameMode));
    else this.source.start(config);
    this.playback?.holdForStartup(this.snapshot !== null);
    return config.seed;
  }

  beginRemote(config: MatchConfig, localPlayerId: PlayerId | null): void {
    if (!isRoomGameMode(config.gameMode)) throw new Error('This game mode is unavailable in rooms.');
    this.begin(localPlayerId === null ? config : claimSeat(config, localPlayerId));
  }

  startReplay(replay: MatchReplay, speed: ReplaySpeed = 1, purpose: ReplayPurpose = 'public'): void {
    if (!isRecordableGameMode(replay.config.gameMode)) throw new Error('This game mode does not support replays.');
    if (!isReplaySource(this.source)) throw new Error('Replay playback is unavailable.');
    if (this.disposed || this.matchId !== null) throw new Error('A replay needs a fresh match session.');
    this.replayMode = true;
    this.replayTotalTicks = replay.totalTicks;
    const config: MatchConfig = {
      ...replay.config,
      boards: replay.config.boards.map((board) => ({
        ...board, players: board.players.map((player) => ({ ...player, local: false })),
      })),
    };
    this.begin(config);
    this.source.startReplay({ ...replay, config }, speed, purpose);
    this.playback?.holdForStartup(this.snapshot !== null);
  }

  setReplaySpeed(speed: ReplaySpeed): void {
    if (!this.disposed && this.replayMode && isReplaySource(this.source)) this.source.setReplaySpeed(speed);
  }

  seekReplay(tick: number): void {
    if (this.disposed || !this.replayMode || !this.snapshot || !isReplaySource(this.source) || !Number.isSafeInteger(tick)) return;
    const target = Math.max(0, Math.min(tick, this.replayTotalTicks));
    const resume = this.resumeAfterSeek || (!this.isPaused && !this.snapshot.finished);
    this.playback?.pause();
    this.resumeAfterSeek = resume;
    this.replaySeeking = true;
    useMatchStore.setState({ replaySeekTick: target, paused: true });
    this.source.seekReplay(target);
  }

  private begin(config: MatchConfig): void {
    if (this.disposed) throw new Error('Cannot start a disposed match session.');
    if (this.matchId !== null) throw new Error('A match session can only be started once.');
    this.matchId = config.matchId;
    this.replayAllowed = isRecordableGameMode(config.gameMode);
    const ownerId = soleLocalPlayer(config);
    const input = new MatchInput({
      canvas: this.options.canvas, config, settings: this.settings, canPause: this.source.canPause,
      snapshotIntervalMs: this.source.snapshotIntervalMs,
      canPlay: () => !this.replayMode && !this.disposed && !this.isPaused && !this.snapshot?.finished,
      send: (playerId, action, controlType) => this.source.send(playerId, action, controlType),
      ...(!this.replayMode && this.options.onControl ? { onControl: this.options.onControl } : {}),
      ...(this.options.touchGeometry ? { touchGeometry: this.options.touchGeometry } : {}),
      onIdentifying: (identifying) => useMatchStore.setState({ identifying }),
    });
    this.input = input;
    if (this.replayMode) input.setEnabled(false);
    const presentation = new MatchPresentation({
      canvas: this.options.canvas, config, ownerId, settings: this.settings,
      allBoardsAudible: !this.replayMode && this.source.canPause,
      source: this.source.canPause ? 'local' : 'online',
      snapshotIntervalMs: this.source.snapshotIntervalMs,
      onFrame: () => {
        this.source.pulse?.();
        this.playback?.advance();
      },
      view: () => ({
        paused: this.isPaused, identifying: input.identifyingPlayers,
        reviewing: useMatchStore.getState().reviewing,
      }),
      publishStreaks: (streaks) => useMatchStore.setState({ streaks }),
      publishRace: (text) => useMatchStore.setState((state) => ({
        raceAnnouncement: text === null ? null : { text, count: (state.raceAnnouncement?.count ?? 0) + 1 },
      })),
      publishRaceChip: (raceChip) => useMatchStore.setState({ raceChip }),
      learnEffects: !this.replayMode,
    });
    this.presentation = presentation;
    if (this.raceStandings) presentation.setRace(this.raceStandings);
    this.playback = new MatchPlayback(this.source, {
      publish: (state) => useMatchStore.setState(state),
      setInputEnabled: (enabled) => input.setEnabled(enabled && !this.replayMode),
      releaseInput: () => input.releaseAll(),
      prepareCountdown: () => presentation.prepareCountdown(),
      startCountdown: (startedAt, seconds) => presentation.startCountdown(startedAt, seconds),
      cancelCountdown: () => presentation.cancelCountdown(),
      suspendMusic: (suspended) => presentation.suspendMusic(suspended),
      onPause: () => { this.resumeAfterSeek = false; },
    }, { countdown: !this.replayMode });
    resetMatchHud(config.gameMode, config.matchMode, ownerId, config.matchId);
    publishOwner(ownerId);
    publishSnapshot(null);
  }

  setInputEnabled(enabled: boolean): void {
    this.input?.setEnabled(enabled && !this.replayMode);
  }

  /** Today's Daily standings for the live race ladder; null ends it. Replays never race. */
  setDailyRace(standings: RaceStandings | null): void {
    if (this.disposed || this.replayMode) return;
    this.raceStandings = standings;
    this.presentation?.setRace(standings);
  }

  /** Sounds a start the server holds (tournament games): ticks, then Go `startsInMs` from now. */
  soundHeldStart(startsInMs: number, seconds: number): void {
    const presentation = this.presentation;
    if (this.disposed || !presentation) return;
    const startedAt = performance.now() + startsInMs - seconds * 1000;
    const begin = () => { if (!this.disposed) presentation.startCountdown(startedAt, seconds); };
    const ready = presentation.prepareCountdown();
    if (ready) void ready.then(begin);
    else begin();
  }

  emit(action: InputAction, playerId?: PlayerId, controlType: ControlType = 'unknown'): void {
    this.input?.emit(action, playerId, controlType);
  }

  pause(): void {
    this.playback?.pause();
  }

  resume(): void {
    if (this.replayMode && (document.hidden || (!this.replaySeeking && this.snapshot?.finished))) return;
    if (this.replaySeeking) { this.resumeAfterSeek = true; return; }
    this.playback?.resume();
  }

  togglePause(): void {
    if (this.isPaused) this.resume();
    else this.pause();
  }

  configure(settings: InputSettings): void {
    if (this.disposed) return;
    this.settings = settings;
    this.input?.configure(settings);
    this.presentation?.configure(settings);
  }

  takeReplay(): MatchReplay | null {
    return this.disposed || this.replayMode || !this.replayAllowed ? null : this.source.takeReplay();
  }

  get replayLimitExceeded(): boolean {
    return this.recordingLimitExceeded;
  }

  /** The last snapshot shown, such as a finished game's final boards. */
  get latestSnapshot(): MatchSnapshot | null {
    return this.snapshot;
  }

  private onSourceError = (error: Error): void => {
    if (this.disposed) return;
    console.error('Game worker failed:', error);
    this.replaySeeking = false;
    this.resumeAfterSeek = false;
    this.playback?.fail();
    useMatchStore.setState({
      starting: false,
      gameError: this.snapshot ? 'The game stopped unexpectedly.' : 'The game could not start.',
      paused: false,
      replaySeekTick: null,
    });
  };

  private onSnapshotMessage = (snapshot: MatchSnapshot, events: readonly BoardEvents[]): void => {
    if (this.disposed || snapshot.matchId !== this.matchId || this.replaySeeking) return;
    this.applySnapshot(snapshot, events);
  };

  private onReplaySeeked = (snapshot: MatchSnapshot): void => {
    if (this.disposed || !this.replayMode || !this.replaySeeking || snapshot.matchId !== this.matchId) return;
    const resume = this.resumeAfterSeek;
    this.replaySeeking = false;
    this.resumeAfterSeek = false;
    this.applySnapshot(snapshot, [], true);
    if (resume && !snapshot.finished && !document.hidden) this.playback?.resume();
  };

  private applySnapshot(snapshot: MatchSnapshot, events: readonly BoardEvents[], seek = false): void {
    const firstSnapshot = this.snapshot === null;
    this.snapshot = snapshot;
    const now = performance.now();
    publishSnapshot(snapshot);
    if (seek) this.presentation?.seek(snapshot, now);
    else this.presentation?.receive(snapshot, events, now);
    this.input?.receive(snapshot, events);
    const quietAnnouncement = seek || document.hidden;
    const announcement = quietAnnouncement ? null
      : architectAnnouncement(snapshot, events, useMatchStore.getState().localPlayerId);
    if (announcement || (quietAnnouncement && useMatchStore.getState().architectAnnouncement)) {
      useMatchStore.setState({ architectAnnouncement: announcement });
    }
    if (firstSnapshot || seek || now - this.lastHudPush >= HUD_INTERVAL_MS || snapshot.finished) {
      this.lastHudPush = now;
      useMatchStore.setState({ ...hudFromMatch(snapshot),
        ...(seek ? { replaySeekTick: null, paused: this.isPaused, reviewing: false } : {}),
      });
    }
    this.playback?.snapshotReceived();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.playback?.dispose();
    this.input?.dispose();
    this.source.dispose();
    this.presentation?.dispose();
  }
}

function randomSeed(): number {
  return Math.floor(Math.random() * 0x7fffffff);
}

/** Marks this device's seat as local so only that board takes keyboard input. */
function claimSeat(config: MatchConfig, localPlayerId: PlayerId): MatchConfig {
  return {
    ...config,
    boards: config.boards.map((board) => ({
      ...board,
      players: board.players.map((player) =>
        player.id === localPlayerId ? { ...player, local: true } : player,
      ),
    })),
  };
}

/** A single human seat owns the focused board; shared-screen players have no sole owner. */
export function soleLocalPlayer(config: MatchConfig): PlayerId | null {
  const local = config.boards.flatMap((board) => board.players).filter((player) => player.local && !player.bot);
  return local.length === 1 ? (local[0]?.id ?? null) : null;
}
