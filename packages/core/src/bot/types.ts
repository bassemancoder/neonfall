import type { InputAction } from '../engine/actions';
import type { BotDifficulty } from '../engine/bots';
import type { GameModeId } from '../engine/modes';
import type { Rng } from '../engine/rng';
import type { PilotSnapshot } from '../engine/snapshot';
import type { PlayerId, RotationMode } from '../engine/types';
import type { BoardSnapshotView } from '../game/BoardSimulation';
import type { MatchMode } from '../game/Match';
import type { Placement } from './placement';

export {
  BOT_DIFFICULTIES,
  DEFAULT_BOT_KIND,
  isBotDifficulty,
  type BotDifficulty,
  type BotSpec,
} from '../engine/bots';

/**
 * Everything a bot is allowed to know, and no more: the frame that was just drawn.
 * A bot reads the same snapshot the renderer does, so it cannot see the seed, the bag,
 * the RNG streams, or how long an affliction has left to run. If a human has to work it
 * out by watching the board, so does the bot.
 */
export interface BotView {
  readonly tick: number;
  readonly matchMode: MatchMode;
  readonly gameMode: GameModeId;
  /** The board this bot plays on, exactly as the renderer receives it. */
  readonly board: BoardSnapshotView;
  /** This bot's own pilot within that board. */
  readonly pilot: PilotSnapshot;
  /** The other boards on screen, for the same reason a human glances across. */
  readonly opponents: readonly BoardSnapshotView[];
}

/** Handed to a factory once, when the match starts. */
export interface BotContext {
  readonly playerId: PlayerId;
  readonly seat: number;
  readonly difficulty: BotDifficulty;
  readonly rotationMode?: RotationMode;
  /** Seeded from the match. The only randomness a bot may use. */
  readonly rng: Rng;
  /**
   * Replaces the bot's own placement search. An online shard leaves the expensive search to a
   * player's browser and only steers toward the placement it sent; null means none has arrived yet.
   */
  readonly planner?: BotPlanner;
}

/** The landing a bot should steer toward for the piece in `view`, or null to keep waiting. */
export type BotPlanner = (view: BotView) => Placement | null;

/**
 * One frame in, one frame of keypresses out. The actions are the same vocabulary the
 * keyboard, gamepad and touch layers emit, and they travel the same path into the board.
 */
export interface Bot {
  readonly kind: string;
  observe(view: BotView): readonly InputAction[];  /**
   * Cells this bot has committed to filling, for others sharing the well to plan around.
   * A human announces this by moving their piece; a bot can simply say so.
  */
  readonly intent?: ReadonlySet<number>;
  checkpoint?(): unknown;
  restoreCheckpoint?(checkpoint: unknown): void;
}

export type BotFactory = (context: BotContext) => Bot;

/** What a bot wants pressed on one tick, ready to be enqueued like any other input. */
export interface BotInput {
  playerId: PlayerId;
  actions: readonly InputAction[];
}
