import type { InputAction } from '../engine/actions';
import { EXTENDED_BOARD, MAX_PLAYERS, STANDARD_BOARD } from '../engine/constants';
import type { GameEvent } from '../engine/events';
import { createGameMode, type GameMode, type GameModeId } from '../engine/modes';
import { isRecordableGameMode, isRoomGameMode } from '../engine/modes/capabilities';
import {
  BLACKOUT_PLACEMENTS,
  CARGO_PIECES,
  DRIFT_PLACEMENTS,
  HASTE_PLACEMENTS,
  QUAKE_PLACEMENTS,
  REVERSE_PLACEMENTS,
} from '../engine/powers';
import { DEFAULT_BLOCK_GEOMETRY, type BlockGeometry, type PlayerId } from '../engine/types';
import {
  BoardSimulation,
  type BoardConfig,
  type BoardSnapshotView,
  type PlayerDescriptor,
  type BoardSimulationCheckpoint,
} from './BoardSimulation';
import type { MatchReplayRecorder } from './MatchReplay';
import { createMatchRules } from './rules';
import type { MatchContext, MatchOutcome, MatchRules } from './rules/MatchRules';

export const MATCH_MODES = ['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const;
export type MatchMode = (typeof MATCH_MODES)[number];

export function supportsMatchGameMode(matchMode: MatchMode, gameMode: GameModeId): boolean {
  return MATCH_MODES.includes(matchMode) && isRoomGameMode(gameMode) &&
    (matchMode !== 'teamWar' || gameMode === 'marathon' || gameMode === 'chill' ||
      gameMode === 'cosmic' || gameMode === 'architect');
}

export interface MatchConfig {
  matchId: string;
  matchMode: MatchMode;
  gameMode: GameModeId;
  /** Shared by every board, so all of them get an identical piece sequence. */
  seed: number;
  /** Piece geometry shared by every board and pilot. Omission is legacy planar play. */
  blockGeometry?: BlockGeometry;
  boards: BoardConfig[];
  chillLevel?: number;
  maxDurationTicks?: number;
  /** Ends an endless versus match at this tick while keeping last-survivor ranking. */
  timeCapTicks?: number;
  dailyChallengeId?: string;
}

export const MAX_TIME_CAP_TICKS = 10_000_000;

export function isValidTimeCap(config: Pick<MatchConfig, 'matchMode' | 'gameMode' | 'timeCapTicks' | 'maxDurationTicks'>): boolean {
  const cap = config.timeCapTicks;
  return cap === undefined || (Number.isSafeInteger(cap) && cap >= 1 && cap <= MAX_TIME_CAP_TICKS &&
    (config.matchMode === 'versus' || config.matchMode === 'versusWar') && config.gameMode === 'marathon' &&
    config.maxDurationTicks === undefined);
}

export interface MatchSnapshot {
  matchId: string;
  matchMode: MatchMode;
  gameMode: GameModeId;
  blockGeometry?: BlockGeometry;
  tick: number;
  finished: boolean;
  boards: BoardSnapshotView[];
  outcome: MatchOutcome;
}

export interface BoardEvents {
  boardId: string;
  events: readonly GameEvent[];
}

export interface MatchTickResult {
  snapshot: MatchSnapshot;
  events: BoardEvents[];
}

export interface MatchCheckpoint {
  version: 1;
  tick: number;
  boards: BoardSimulationCheckpoint[];
}

function hasExactKeys(value: unknown, expected: readonly string[]): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  const shape = [...expected].sort();
  return keys.length === shape.length && keys.every((key, index) => key === shape[index]);
}

function validateArchitectConfig(config: MatchConfig): void {
  if (config.gameMode !== 'architect') return;
  const players = config.boards.flatMap((board) => board.players);
  const shared = config.matchMode === 'coop' || config.matchMode === 'teamWar';
  const validCount = config.matchMode === 'solo' ? players.length === 1
    : config.matchMode === 'teamWar' ? players.length === 4 : players.length >= 2 && players.length <= MAX_PLAYERS;
  const boardCount = config.matchMode === 'solo' || config.matchMode === 'coop' ? 1
    : config.matchMode === 'teamWar' ? 2 : players.length;
  if (!supportsMatchGameMode(config.matchMode, config.gameMode) || !validCount ||
    config.boards.length !== boardCount ||
    new Set(config.boards.map((board) => board.boardId)).size !== boardCount ||
    new Set(players.map((player) => player.id)).size !== players.length ||
    new Set(players.map((player) => player.seat)).size !== players.length ||
    players.some((player) => !player.id || !Number.isInteger(player.seat) || player.seat < 0 || player.seat >= MAX_PLAYERS) ||
    config.boards.some((board) => {
      const dimensions = board.dimensions ?? STANDARD_BOARD;
      const width = dimensions.width;
      return !board.boardId || (!shared && board.players.length !== 1) ||
        (config.matchMode === 'teamWar' && board.players.length !== 2) ||
        (board.powers && config.matchMode !== 'versusWar') ||
        (shared ? board.clearDelayTicks !== 0 : board.clearDelayTicks !== undefined) ||
        (width !== STANDARD_BOARD.width && !(config.matchMode === 'coop' && width === EXTENDED_BOARD.width)) ||
        dimensions.height !== STANDARD_BOARD.height ||
        dimensions.visibleTop !== STANDARD_BOARD.visibleTop ||
        dimensions.visibleHeight !== STANDARD_BOARD.visibleHeight;
    }) || config.dailyChallengeId !== undefined || config.maxDurationTicks !== undefined) {
    throw new Error('Invalid Architect configuration');
  }
}

/** Spreads a line count over the targets, handing the remainder out one at a time. */
function split(total: number, targets: number): number[] {
  const share = Math.floor(total / targets);
  let remainder = total - share * targets;
  return Array.from({ length: targets }, () => {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    return share + extra;
  });
}

/**
 * Aggregate root for a game session. Owns one or more boards, each with one or more
 * pilots, all advanced on the same tick and seeded identically.
 */
export class Match {
  readonly id: string;
  readonly matchMode: MatchMode;
  readonly gameMode: GameMode;
  readonly seed: number;
  readonly blockGeometry: BlockGeometry;

  private readonly order: BoardSimulation[];
  private readonly boardOf = new Map<PlayerId, BoardSimulation>();
  private readonly rules: MatchRules;
  private recorder: MatchReplayRecorder | null = null;
  private tickCount = 0;

  constructor(config: MatchConfig) {
    if (config.boards.length === 0) throw new Error('A match needs at least one board');
    validateArchitectConfig(config);
    if (config.maxDurationTicks !== undefined && (config.matchMode !== 'solo' ||
      config.gameMode !== 'marathon' || config.boards.length !== 1 || config.boards[0].players.length !== 1)) {
      throw new Error('A duration override requires solo Marathon');
    }
    if (!isValidTimeCap(config)) throw new Error('A time cap requires versus Marathon');
    if (config.matchMode === 'teamWar') {
      const players = config.boards.flatMap((board) => board.players);
      if (!supportsMatchGameMode(config.matchMode, config.gameMode) || config.boards.length !== 2 ||
        new Set(config.boards.map((board) => board.boardId)).size !== 2 ||
        new Set(players.map((player) => player.id)).size !== 4 ||
        new Set(players.map((player) => player.seat)).size !== 4 ||
        players.some((player) => !Number.isInteger(player.seat) || player.seat < 0 || player.seat > 3) ||
        config.boards.some((board) => board.players.length !== 2 || board.powers ||
          board.clearDelayTicks !== 0 || !board.dimensions ||
          board.dimensions.width !== STANDARD_BOARD.width ||
          board.dimensions.height !== STANDARD_BOARD.height ||
          board.dimensions.visibleTop !== STANDARD_BOARD.visibleTop ||
          board.dimensions.visibleHeight !== STANDARD_BOARD.visibleHeight)) {
        throw new Error('Invalid Team War configuration');
      }
    }

    this.id = config.matchId;
    this.matchMode = config.matchMode;
    this.gameMode = createGameMode(config.gameMode, config);
    this.seed = config.seed;
    this.blockGeometry = config.blockGeometry ?? DEFAULT_BLOCK_GEOMETRY;

    this.order = config.boards.map(
      (board, index) => new BoardSimulation(
        board, this.gameMode, config.seed, config.matchMode === 'teamWar', index, this.blockGeometry,
      ),
    );
    this.rules = createMatchRules(config.matchMode, config.timeCapTicks);
    for (const board of this.order) {
      for (const player of board.players) this.boardOf.set(player.id, board);
    }
  }

  get boards(): readonly BoardSimulation[] {
    return this.order;
  }

  get players(): readonly PlayerDescriptor[] {
    return this.order.flatMap((board) => [...board.players]);
  }

  get localPlayers(): readonly PlayerDescriptor[] {
    return this.players.filter((player) => player.local);
  }

  board(boardId: string): BoardSimulation | undefined {
    return this.order.find((board) => board.id === boardId);
  }

  boardForPlayer(playerId: PlayerId): BoardSimulation | undefined {
    return this.boardOf.get(playerId);
  }

  /** Input buffers until the next advance, so it belongs to the tick that advance produces. */
  enqueue(playerId: PlayerId, actions: readonly InputAction[]): void {
    const board = this.boardOf.get(playerId);
    if (!board) return;
    const accepted = board.enqueue(playerId, actions);
    this.recorder?.record(this.tickCount + 1, playerId, accepted);
  }

  setRecorder(recorder: MatchReplayRecorder | null): void {
    if (recorder && !isRecordableGameMode(this.gameMode.id)) {
      throw new Error('This game mode does not support recording');
    }
    this.recorder = recorder;
  }

  checkpoint(): MatchCheckpoint {
    return structuredClone({ version: 1 as const, tick: this.tickCount, boards: this.order.map((board) => board.checkpoint()) });
  }

  restoreCheckpoint(checkpoint: MatchCheckpoint): void {
    if (!hasExactKeys(checkpoint, ['version', 'tick', 'boards']) || checkpoint.version !== 1 ||
      !Number.isSafeInteger(checkpoint.tick) || checkpoint.tick < 0 ||
      !Array.isArray(checkpoint.boards) || checkpoint.boards.length !== this.order.length ||
      checkpoint.boards.some((board, index) => board.boardId !== this.order[index]?.id || board.state.tick !== checkpoint.tick)) {
      throw new Error('Invalid match checkpoint');
    }
    this.order.forEach((board, index) => board.restoreCheckpoint(checkpoint.boards[index]!));
    this.tickCount = checkpoint.tick;
  }

  setConnected(playerId: PlayerId, connected: boolean): void {
    this.boardOf.get(playerId)?.setConnected(playerId, connected);
  }

  setSubstitute(playerId: PlayerId, active: boolean): void {
    this.boardOf.get(playerId)?.setSubstitute(playerId, active);
  }

  setPing(playerId: PlayerId, ping: number): void {
    this.boardOf.get(playerId)?.setPing(playerId, ping);
  }

  advance(): MatchTickResult {
    const events = this.step();
    return { snapshot: this.snapshot(), events };
  }

  step(): BoardEvents[] {
    this.tickCount++;

    const events: BoardEvents[] = [];
    for (const board of this.order) {
      const boardEvents = board.advance();
      if (boardEvents.length > 0) events.push({ boardId: board.id, events: boardEvents });
    }

    this.routeGarbage();

    return events;
  }

  /** War mode only: a board's attack is split evenly across its surviving opponents. */
  private routeGarbage(): void {
    if (this.matchMode !== 'versusWar' && this.matchMode !== 'teamWar') return;

    for (let sourceIndex = 0; sourceIndex < this.order.length; sourceIndex++) {
      const source = this.order[sourceIndex]!;
      const attack = source.drainOutgoingAttack();
      if (
        attack.standard <= 0 &&
        attack.onTop <= 0 &&
        !attack.reverse &&
        !attack.blackout &&
        !attack.haste &&
        !attack.drift &&
        !attack.quake &&
        !attack.cargo
      ) {
        continue;
      }

      const targets = [];
      for (let offset = 1; offset < this.order.length; offset++) {
        const target = this.order[(sourceIndex + offset) % this.order.length]!;
        if (!target.finished) targets.push(target);
      }
      if (targets.length === 0) continue;
      source.recordGarbageSent(attack.standard + attack.onTop);

      // Each kind is split on its own, so a remainder never turns one kind into the other.
      const standard = split(attack.standard, targets.length);
      const onTop = split(attack.onTop, targets.length);
      targets.forEach((target, index) => {
        target.receiveGarbage(standard[index] as number, onTop[index] as number);
        // Nothing to divide: an affliction reaches every opponent whole.
        if (attack.reverse) target.receiveReverse(REVERSE_PLACEMENTS);
        if (attack.blackout) target.receiveBlackout(BLACKOUT_PLACEMENTS);
        if (attack.haste) target.receiveHaste(HASTE_PLACEMENTS);
        if (attack.drift) target.receiveDrift(DRIFT_PLACEMENTS);
        if (attack.quake) target.receiveQuake(QUAKE_PLACEMENTS);
        if (attack.cargo) target.receiveCargo(CARGO_PIECES);
      });
    }
  }

  outcome(): MatchOutcome {
    return this.rules.resolve(this.context());
  }

  private context(): MatchContext {
    return { boards: this.order, mode: this.gameMode, tick: this.tickCount };
  }

  snapshot(): MatchSnapshot {
    const boards = this.order.map((board) => board.snapshot());
    const finished = this.finished;
    if (finished) for (const board of boards) {
      if (board.cosmicWarning) board.cosmicWarning = null;
    }
    const context = this.context();
    context.snapshots = boards;

    return {
      matchId: this.id,
      matchMode: this.matchMode,
      gameMode: this.gameMode.id,
      blockGeometry: this.blockGeometry,
      tick: this.tickCount,
      finished,
      boards,
      outcome: this.rules.resolve(context),
    };
  }

  reset(seed: number = this.seed): void {
    this.tickCount = 0;
    for (const board of this.order) board.reset(seed);
  }

  /** How the match ends depends on the mode; the rules own that decision. */
  get finished(): boolean {
    return this.rules.isFinished(this.context());
  }

  get isVersus(): boolean {
    return this.matchMode === 'versus' || this.matchMode === 'versusWar' || this.matchMode === 'teamWar';
  }
}
