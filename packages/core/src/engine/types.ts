import type { PieceType, Rotation } from './pieces';
import type { PowerId } from './powers';
import { SOFT_DROP_MULTIPLIER } from './timing';

export type PlayerId = string;

export const BLOCK_GEOMETRIES = ['planar', 'projected3d'] as const;
export type BlockGeometry = (typeof BLOCK_GEOMETRIES)[number];
export const DEFAULT_BLOCK_GEOMETRY: BlockGeometry = 'planar';

export function isBlockGeometry(value: unknown): value is BlockGeometry {
  return value === 'planar' || value === 'projected3d';
}

export type GameStatus = 'playing' | 'gameOver';
export type EndReason = 'blockOut' | 'lockOut' | 'goalReached' | 'timeUp';

/** Topping out is elimination; reaching a goal or the clock is finishing a run. */
export function isEliminationReason(reason: EndReason | null): boolean {
  return reason === 'blockOut' || reason === 'lockOut';
}

export interface ActivePiece {
  type: PieceType;
  rotation: Rotation;
  /** Present only in the local projected-3D prototype. */
  projectedOrientation?: number;
  x: number;
  y: number;
}

/** A piece waiting in the preview. Its power is inert until the piece spawns. */
export interface QueuedPiece {
  type: PieceType;
  power: PowerId | null;
  /** Set only when a piece comes back out of hold, still carrying its live charge. */
  charge?: number;
}

/** A power riding a piece, and then riding the cells it locked into. */
export interface Charge {
  slot: number;
  power: PowerId;
  /** Placements by other pieces left before the power drains away. */
  placementsLeft: number;
  ownerId: PlayerId;
}

/** What one player contributed to a board. Meaningful in coop, where a board is shared. */
export interface PilotStats {
  score: number;
  lines: number;
  piecesPlaced: number;
  attackSent: number;
}

/**
 * How the score was earned, rather than only what it came to. These are counters, never
 * read back by the engine, so they can grow without touching a rule. They live on the
 * board rather than on each pilot: a coop well is scored as one, and the wire carries
 * these once per board instead of once per seat.
 */
export interface ClearCounts {
  singles: number;
  doubles: number;
  triples: number;
  fourLineClears: number;
  /** Every T-spin recognised, mini or full, whether or not it cleared anything. */
  tSpins: number;
  tSpinSingles: number;
  tSpinDoubles: number;
  tSpinTriples: number;
  perfectClears: number;
  /** Longest chains reached, kept because the live counters reset as they are read. */
  maxCombo: number;
  backToBackChain: number;
  maxBackToBack: number;
  holds: number;
  powersFired: number;
}

export interface Stats extends ClearCounts {
  score: number;
  lines: number;
  level: number;
  piecesPlaced: number;
  /** -1 means no active chain; 0 is the first clear of a chain. */
  combo: number;
  backToBack: boolean;
  attackSent: number;
  /** Garbage actually routed to opponents, after cancelling this board's pending attack. */
  garbageSent: number;
  /** All incoming garbage, including rows later cancelled or still waiting to land. */
  garbageReceived: number;
  elapsedTicks: number;
}

/** The counters above, all starting at nothing. */
export function createClearCounts(): ClearCounts {
  return {
    singles: 0,
    doubles: 0,
    triples: 0,
    fourLineClears: 0,
    tSpins: 0,
    tSpinSingles: 0,
    tSpinDoubles: 0,
    tSpinTriples: 0,
    perfectClears: 0,
    maxCombo: 0,
    backToBackChain: 0,
    maxBackToBack: 0,
    holds: 0,
    powersFired: 0,
  };
}

/**
 * Player-tunable values that change gameplay. They live in game state, not in UI
 * settings, because a replay is only reproducible if they travel with it.
 */
export interface GameConfig {
  softDropMultiplier: number;
  rotationMode?: RotationMode;
}

export type RotationMode = 'srs' | 'stable';

export function isRotationMode(value: unknown): value is RotationMode {
  return value === 'srs' || value === 'stable';
}

export const DEFAULT_GAME_CONFIG: GameConfig = {
  softDropMultiplier: SOFT_DROP_MULTIPLIER,
  rotationMode: 'srs',
};

/**
 * Everything that used to be "the current piece's" on a single-piece board. One per
 * player, so a shared coop board can carry several falling pieces at once.
 */
export interface PilotState {
  playerId: PlayerId;
  /** Horizontal lane used for spawning, so pilots do not spawn on top of each other. */
  lane: number;
  active: ActivePiece | null;
  ghostY: number;
  hold: PieceType | null;
  holdLocked: boolean;
  /** Personal preview, refilled from the board's shared bag. */
  queue: QueuedPiece[];
  /** Charge slot on the falling piece, and on the held one, or 0 for none. */
  activeCharge: number;
  holdCharge: number;

  gravityAccum: number;
  /** Skipped entry rows credited only to a hard drop before the piece first moves down. */
  spawnDropRows: number;
  /** Elapsed landing grace since first contact; only reaching a new lowest row restarts it. */
  lockTimer: number;
  /** Lowest cell row the active piece has reached since it spawned. */
  lowestRow: number;
  grounded: boolean;
  softDropping: boolean;

  /** Needed for T-spin detection: only rotations can produce one. */
  rotatedLast: boolean;
  lastKickIndex: number;

  config: GameConfig;
  stats: PilotStats;
}

export function createPilotStats(): PilotStats {
  return { score: 0, lines: 0, piecesPlaced: 0, attackSent: 0 };
}
