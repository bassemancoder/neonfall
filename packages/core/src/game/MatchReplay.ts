import { INPUT_ACTIONS, type InputAction } from '../engine/actions';
import { isRecordableGameMode } from '../engine/modes/capabilities';
import type { PlayerId } from '../engine/types';
import { Match, type MatchConfig } from './Match';

export const MATCH_REPLAY_VERSION = 1;

export interface MatchReplayFrame {
  tick: number;
  playerId: PlayerId;
  actions: InputAction[];
}

export interface MatchReplay {
  version: typeof MATCH_REPLAY_VERSION;
  config: MatchConfig;
  /** Sparse: only ticks that carried input are stored. */
  frames: MatchReplayFrame[];
  totalTicks: number;
}

export interface MatchReplayRecorderCheckpoint {
  version: 1;
  config: MatchConfig;
  maxTicks: number;
  maxFrames: number;
  frames: MatchReplayFrame[];
  lastTick: number;
  overrun: boolean;
}

function hasExactKeys(value: unknown, expected: readonly string[]): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  const shape = [...expected].sort();
  return keys.length === shape.length && keys.every((key, index) => key === shape[index]);
}

function copyConfig(config: MatchConfig): MatchConfig {
  return {
    ...config,
    boards: config.boards.map((board) => ({
      ...board,
      ...(board.dimensions ? { dimensions: { ...board.dimensions } } : {}),
      players: board.players.map((player) => ({
        ...player,
        ...(player.bot ? { bot: { ...player.bot } } : {}),
        ...(player.config ? { config: { ...player.config } } : {}),
      })),
    })),
  };
}

export class MatchReplayRecorder {
  private readonly config: MatchConfig;
  private readonly maxTicks: number;
  private readonly maxFrames: number;
  private frames: MatchReplayFrame[] = [];
  private lastTick = 0;
  private overrun = false;

  constructor(config: MatchConfig, maxTicks = Number.MAX_SAFE_INTEGER, maxFrames = Number.MAX_SAFE_INTEGER) {
    if (!isRecordableGameMode(config.gameMode)) throw new Error('This game mode does not support recording');
    this.config = copyConfig(config);
    this.maxTicks = maxTicks;
    this.maxFrames = maxFrames;
  }

  checkpoint(): MatchReplayRecorderCheckpoint {
    return structuredClone({
      version: 1 as const,
      config: this.config,
      maxTicks: this.maxTicks,
      maxFrames: this.maxFrames,
      frames: this.frames,
      lastTick: this.lastTick,
      overrun: this.overrun,
    });
  }

  static restore(checkpoint: MatchReplayRecorderCheckpoint): MatchReplayRecorder {
    if (!hasExactKeys(checkpoint, ['version', 'config', 'maxTicks', 'maxFrames', 'frames', 'lastTick', 'overrun']) ||
      checkpoint.version !== 1 || !isRecordableGameMode(checkpoint.config?.gameMode) ||
      !Number.isSafeInteger(checkpoint.maxTicks) || checkpoint.maxTicks < 0 ||
      !Number.isSafeInteger(checkpoint.maxFrames) || checkpoint.maxFrames < 0 ||
      !Number.isSafeInteger(checkpoint.lastTick) || checkpoint.lastTick < 0 || checkpoint.lastTick > checkpoint.maxTicks ||
      typeof checkpoint.overrun !== 'boolean' || !Array.isArray(checkpoint.frames) ||
      checkpoint.frames.length > Math.min(checkpoint.maxFrames, 1_000_000) ||
      (checkpoint.overrun && checkpoint.frames.length !== 0)) {
      throw new Error('Invalid replay recorder checkpoint');
    }
    const validPlayers = new Set(checkpoint.config.boards.flatMap((board) => board.players.map((player) => player.id)));
    let lastFrameTick = 0;
    for (const frame of checkpoint.frames) {
      if (!hasExactKeys(frame, ['tick', 'playerId', 'actions']) ||
        !Number.isSafeInteger(frame.tick) || frame.tick < 1 || frame.tick > checkpoint.lastTick ||
        frame.tick < lastFrameTick || !validPlayers.has(frame.playerId) || !Array.isArray(frame.actions) ||
        frame.actions.length === 0 || frame.actions.length > 240 ||
        frame.actions.some((action) => !INPUT_ACTIONS.includes(action))) {
        throw new Error('Invalid replay recorder frame');
      }
      lastFrameTick = frame.tick;
    }
    const recorder = new MatchReplayRecorder(checkpoint.config, checkpoint.maxTicks, checkpoint.maxFrames);
    recorder.frames = structuredClone(checkpoint.frames);
    recorder.lastTick = checkpoint.lastTick;
    recorder.overrun = checkpoint.overrun;
    return recorder;
  }

  /** A run past the limit stops being recorded, so a long match cannot grow without bound. */
  get truncated(): boolean {
    return this.overrun;
  }

  record(tick: number, playerId: PlayerId, actions: readonly InputAction[]): void {
    if (tick > this.maxTicks || (actions.length > 0 && this.frames.length >= this.maxFrames)) {
      this.overrun = true;
      this.frames = [];
      return;
    }
    if (this.overrun) return;

    this.lastTick = Math.max(this.lastTick, tick);
    if (actions.length === 0) return;
    this.frames.push({ tick, playerId, actions: [...actions] });
  }

  finish(totalTicks = this.lastTick): MatchReplay {
    return {
      version: MATCH_REPLAY_VERSION,
      config: copyConfig(this.config),
      frames: this.frames.map((frame) => ({ ...frame, actions: [...frame.actions] })),
      totalTicks,
    };
  }
}

/**
 * Replays a whole match headlessly. Proves that the match config plus a per-player
 * input log fully determines every board, which is what lockstep netcode will rely on.
 */
export function playMatchReplay(replay: MatchReplay): Match {
  if (!isRecordableGameMode(replay.config.gameMode)) throw new Error('Unsupported replay game mode');
  const match = new Match(replay.config);

  const byTick = new Map<number, MatchReplayFrame[]>();
  for (const frame of replay.frames) {
    const existing = byTick.get(frame.tick);
    if (existing) existing.push(frame);
    else byTick.set(frame.tick, [frame]);
  }

  /*
   * Runs the full recorded length rather than stopping at `finished`: in versus one board
   * can top out while the others keep playing, and cutting short would diverge.
   */
  for (let tick = 1; tick <= replay.totalTicks; tick++) {
    for (const frame of byTick.get(tick) ?? []) {
      match.enqueue(frame.playerId, frame.actions);
    }
    match.advance();
  }

  return match;
}

/** Stable summary of every board, used to compare two runs of the same match. */
export function matchFingerprint(match: Match): string {
  const snapshot = match.snapshot();
  return snapshot.boards
    .map((board) =>
      [
        board.boardId,
        board.tick,
        board.status,
        board.endReason ?? '-',
        board.stats.score,
        board.stats.lines,
        board.stats.attackSent,
        board.stats.garbageSent,
        board.stats.garbageReceived,
        board.pilots.map((pilot) => `${pilot.playerId}:${pilot.stats.score}`).join(','),
        Array.from(board.cells).join(''),
      ].join('|'),
    )
    .join('#');
}
