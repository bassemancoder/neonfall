import type { InputAction } from './actions';
import { createGameMode, type GameModeId, type GameModeOptions } from './modes';
import { isRecordableGameMode, type RecordableGameModeId } from './modes/capabilities';
import { tickBoard } from './reducer';
import { createBoardState, type BoardState } from './state';
import { DEFAULT_GAME_CONFIG, type GameConfig } from './types';

export const REPLAY_VERSION = 1;

/** Replays cover one board with one pilot; match-level replay comes with multiplayer. */
export const REPLAY_PLAYER_ID = 'local';

export interface ReplayFrame {
  tick: number;
  actions: InputAction[];
}

export interface Replay {
  version: typeof REPLAY_VERSION;
  mode: RecordableGameModeId;
  chillLevel?: number;
  seed: number;
  config: GameConfig;
  /** Sparse: only ticks that carried input are stored. */
  frames: ReplayFrame[];
  totalTicks: number;
}

export class ReplayRecorder {
  private frames: ReplayFrame[] = [];
  private lastTick = 0;
  private readonly mode: RecordableGameModeId;
  private readonly chillLevel: number | undefined;
  private readonly seed: number;
  private readonly config: GameConfig;

  constructor(mode: GameModeId, seed: number, config: GameConfig = DEFAULT_GAME_CONFIG, options: Pick<GameModeOptions, 'chillLevel'> = {}) {
    if (!isRecordableGameMode(mode)) throw new Error('This game mode does not support recording');
    const gameMode = createGameMode(mode, options);
    this.mode = mode;
    this.chillLevel = mode === 'chill' ? gameMode.startLevel : undefined;
    this.seed = seed;
    this.config = config;
  }

  record(tickNumber: number, actions: readonly InputAction[]): void {
    this.lastTick = Math.max(this.lastTick, tickNumber);
    if (actions.length === 0) return;
    this.frames.push({ tick: tickNumber, actions: [...actions] });
  }

  finish(totalTicks = this.lastTick): Replay {
    return {
      version: REPLAY_VERSION,
      mode: this.mode,
      ...(this.chillLevel !== undefined ? { chillLevel: this.chillLevel } : {}),
      seed: this.seed,
      config: this.config,
      frames: [...this.frames],
      totalTicks,
    };
  }
}

/**
 * Replays a recording headlessly. This is the proof that seed plus input log fully
 * determines the game, which is the precondition for lockstep multiplayer.
 */
export function playReplay(replay: Replay): BoardState {
  if (!isRecordableGameMode(replay.mode)) throw new Error('Unsupported replay game mode');
  let state = createBoardState({
    mode: createGameMode(replay.mode, replay),
    seed: replay.seed,
    seats: [{ playerId: REPLAY_PLAYER_ID, config: replay.config ?? DEFAULT_GAME_CONFIG }],
  });

  const byTick = new Map<number, InputAction[]>();
  for (const frame of replay.frames) {
    const existing = byTick.get(frame.tick);
    if (existing) existing.push(...frame.actions);
    else byTick.set(frame.tick, [...frame.actions]);
  }

  for (let t = 1; t <= replay.totalTicks; t++) {
    const actions = byTick.get(t) ?? [];
    state = tickBoard(state, [{ playerId: REPLAY_PLAYER_ID, actions }]).state;
    if (state.status !== 'playing') break;
  }

  return state;
}

/** Stable summary used to compare two runs of the same replay. */
export function replayFingerprint(state: BoardState): string {
  return [
    state.tick,
    state.status,
    state.endReason ?? '-',
    state.stats.score,
    state.stats.lines,
    state.stats.level,
    state.stats.piecesPlaced,
    state.stats.attackSent,
    Array.from(state.grid.cells).join(''),
  ].join('|');
}
