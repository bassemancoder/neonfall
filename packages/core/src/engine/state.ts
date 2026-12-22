import { createBag, drawPiece, type Bag } from './bag';
import { createGrid, type Grid } from './board';
import { NEXT_PREVIEW_COUNT, STANDARD_BOARD, type BoardDimensions } from './constants';
import { createCosmicState, type CosmicState } from './cosmic';
import { createArchitectState, type ArchitectState } from './architect';
import type { GameMode } from './modes/GameMode';
import { POWER_CHANCE_PERCENT, POWER_IDS, type PowerId } from './powers';
import { createRng, nextInt, type Rng } from './rng';
import { LINE_CLEAR_DELAY_TICKS } from './timing';
import {
  createClearCounts,
  createPilotStats,
  DEFAULT_GAME_CONFIG,
  type Charge,
  type BlockGeometry,
  type EndReason,
  type GameConfig,
  type GameStatus,
  type PilotState,
  type PlayerId,
  type QueuedPiece,
  type Stats,
} from './types';

export type {
  ActivePiece,
  EndReason,
  GameConfig,
  GameStatus,
  PilotState,
  PilotStats,
  PlayerId,
  Stats,
} from './types';
export { DEFAULT_GAME_CONFIG } from './types';

export interface PilotSeat {
  playerId: PlayerId;
  config?: GameConfig;
}

export interface BoardStateOptions {
  mode: GameMode;
  seed: number;
  seats: PilotSeat[];
  dimensions?: BoardDimensions;
  /** All game modes default to immediate clears. */
  clearDelayTicks?: number;
  /** Off everywhere but the powers mode, where some pieces arrive charged. */
  powers?: boolean;
  garbageOnLock?: boolean;
  boardIndex?: number;
  blockGeometry?: BlockGeometry;
}

export interface BoardState {
  tick: number;
  status: GameStatus;
  endReason: EndReason | null;
  /** Shared, stateless strategy; safe to hold by reference across clones. */
  mode: GameMode;
  blockGeometry: BlockGeometry;

  grid: Grid;
  pilots: PilotState[];
  /** One bag per board, so every pilot draws from the same sequence. */
  bag: Bag;

  clearDelay: number;
  clearDelayTicks: number;
  pendingClearRows: readonly number[];

  /** Lines waiting to be pushed under this board, and the stream that picks their holes. */
  garbageQueue: number;
  garbageOnLock: boolean;
  /** Lines waiting to be dropped on top of the stack instead of under it. */
  onTopQueue: number;
  garbageRng: Rng;
  /** Attack produced since the last drain; the match routes it to opponents. */
  outgoingAttack: number;
  outgoingOnTop: number;
  /** Set when a Reverse goes out, cleared once the match has handed it on. */
  outgoingReverse: boolean;
  /** Placements left steering backwards. Nothing announces it: the surprise is the point. */
  reversedFor: number;
  outgoingBlackout: boolean;
  /** Placements left with the next queue withheld. */
  blindFor: number;
  outgoingHaste: boolean;
  /** Placements left at raised gravity. */
  hastedFor: number;
  outgoingDrift: boolean;
  /** Placements left sliding a column left on every lock. */
  driftingFor: number;
  outgoingQuake: boolean;
  /** Placements left with the top of the stack knocked out of line. */
  quakingFor: number;
  /**
   * Set when a Cargo goes out. It needs no countdown of its own: the delivery is one
   * rewrite of the queue, and after that there is nothing left to wear off.
   */
  outgoingCargo: boolean;

  /** Live charges, at most one per slot. Slot 0 means no charge, so it is never used. */
  charges: Charge[];
  nextChargeSlot: number;
  /** Its own stream, so rolling for a power never moves the piece sequence. */
  powerRng: Rng;
  powers: boolean;
  cosmic?: CosmicState;
  architect?: ArchitectState;

  stats: Stats;
}

function createPilot(seat: PilotSeat, lane: number): PilotState {
  return {
    playerId: seat.playerId,
    lane,
    active: null,
    ghostY: 0,
    hold: null,
    holdLocked: false,
    queue: [],
    activeCharge: 0,
    holdCharge: 0,

    gravityAccum: 0,
    spawnDropRows: 0,
    lockTimer: 0,
    lowestRow: 0,
    grounded: false,
    softDropping: false,

    rotatedLast: false,
    lastKickIndex: 0,

    config: seat.config ?? DEFAULT_GAME_CONFIG,
    stats: createPilotStats(),
  };
}

/**
 * Rolls for a power on every queued piece, charged or not, so the stream advances at the
 * same rate on every board and all players meet the same specials.
 */
export function drawQueued(bag: Bag, rng: Rng, powers: boolean): QueuedPiece {
  const type = drawPiece(bag);
  if (!powers) return { type, power: null };

  const charged = nextInt(rng, 100) < POWER_CHANCE_PERCENT;
  const power: PowerId | null = charged
    ? (POWER_IDS[nextInt(rng, POWER_IDS.length)] as PowerId)
    : null;
  return { type, power };
}

export function createBoardState(options: BoardStateOptions): BoardState {
  if (options.seats.length === 0) throw new Error('A board needs at least one pilot');

  const dimensions = options.dimensions ?? STANDARD_BOARD;
  const bag = createBag(createRng(options.seed));
  const pilots = options.seats.map(createPilot);
  const powers = options.powers ?? false;
  const powerRng = createRng((options.seed ^ 0x85ebca6b) >>> 0);

  // Round-robin the initial deal so pilots alternate through the shared bag.
  for (let depth = 0; depth < NEXT_PREVIEW_COUNT; depth++) {
    for (const pilot of pilots) pilot.queue.push(drawQueued(bag, powerRng, powers));
  }

  return {
    tick: 0,
    status: 'playing',
    endReason: null,
    mode: options.mode,
    blockGeometry: options.blockGeometry ?? 'planar',

    grid: createGrid(dimensions),
    pilots,
    bag,

    clearDelay: 0,
    clearDelayTicks: options.clearDelayTicks ?? LINE_CLEAR_DELAY_TICKS,
    pendingClearRows: [],

    garbageQueue: 0,
    garbageOnLock: options.garbageOnLock ?? false,
    onTopQueue: 0,
    // A separate stream: drawing holes from the bag RNG would move the piece sequence.
    garbageRng: createRng((options.seed ^ 0x9e3779b9) >>> 0),
    outgoingAttack: 0,
    outgoingOnTop: 0,
    outgoingReverse: false,
    reversedFor: 0,
    outgoingBlackout: false,
    blindFor: 0,
    outgoingHaste: false,
    hastedFor: 0,
    outgoingDrift: false,
    driftingFor: 0,
    outgoingQuake: false,
    quakingFor: 0,
    outgoingCargo: false,

    charges: [],
    nextChargeSlot: 1,
    powerRng,
    powers,
    ...(options.mode.id === 'cosmic' ? { cosmic: createCosmicState(options.seed, options.boardIndex) } : {}),
    ...(options.mode.id === 'architect' ? { architect: createArchitectState(options.seed) } : {}),

    stats: {
      score: 0,
      lines: 0,
      level: options.mode.startLevel,
      piecesPlaced: 0,
      combo: -1,
      backToBack: false,
      attackSent: 0,
      garbageSent: 0,
      garbageReceived: 0,
      elapsedTicks: 0,
      ...createClearCounts(),
    },
  };
}

export function pilotOf(state: BoardState, playerId: PlayerId): PilotState | undefined {
  return state.pilots.find((pilot) => pilot.playerId === playerId);
}
