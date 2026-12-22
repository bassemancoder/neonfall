import { INPUT_ACTIONS, TickInputBudget, type InputAction, type TickInputBudgetCheckpoint } from '../engine/actions';
import type { BotSpec } from '../engine/bots';
import { BLUEPRINT_IDS, EXPIRY_PENALTY } from '../engine/architect';
import { COSMIC_DEBRIS_CELL } from '../engine/cosmic';
import type { BoardDimensions } from '../engine/constants';
import type { GameEvent } from '../engine/events';
import type { GameMode } from '../engine/modes';
import { POWER_IDS } from '../engine/powers';
import { applyCargo, applyHaste, bottomRow, tickBoard, type PilotInput } from '../engine/reducer';
import { toBoardSnapshot, type BoardSnapshot } from '../engine/snapshot';
import { createBoardState, type BoardState } from '../engine/state';
import {
  isEliminationReason,
  type ActivePiece,
  type EndReason,
  type BlockGeometry,
  type GameConfig,
  type GameStatus,
  type PlayerId,
  type Stats,
} from '../engine/types';

export interface PlayerDescriptor {
  id: PlayerId;
  name: string;
  /** Local players take input from this device; remote ones arrive over the network. */
  local: boolean;
  /** Control layout this player uses. Stays fixed even when their position changes. */
  seat: number;
  /** False while an online player's socket is dropped; their board keeps playing. */
  connected?: boolean;
  /** Round trip time in milliseconds, for online play only. */
  ping?: number;
  /** Set when nobody is holding the controls: the host drives this seat instead. */
  bot?: BotSpec;
  /** Temporary CPU control leaves the original human descriptor and preferences intact. */
  substituteBot?: BotSpec;
  botAssisted?: boolean;
  config?: GameConfig;
}

export interface BoardConfig {
  boardId: string;
  /** More than one player means a shared coop board. */
  players: PlayerDescriptor[];
  dimensions?: BoardDimensions;
  clearDelayTicks?: number;
  /** Charged pieces, in the powers variant of versus war. */
  powers?: boolean;
}

/** Attack leaving a board, split by how it lands on whoever receives it. */
export interface Attack {
  standard: number;
  onTop: number;
  reverse: boolean;
  blackout: boolean;
  haste: boolean;
  drift: boolean;
  quake: boolean;
  cargo: boolean;
}

export interface BoardSnapshotView extends BoardSnapshot {
  boardId: string;
  players: SnapshotPlayer[];
}

type BoardStateCheckpoint = Omit<BoardState, 'mode' | 'grid'> & {
  grid: { dimensions: BoardDimensions; cells: number[] };
};

export interface BoardSimulationCheckpoint {
  version: 1;
  boardId: string;
  state: BoardStateCheckpoint;
  players: PlayerDescriptor[];
  pending: Array<{
    playerId: PlayerId;
    actions: InputAction[];
    budget: TickInputBudgetCheckpoint;
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: unknown, shape: object): boolean {
  if (!isRecord(value)) return false;
  const expected = Object.keys(shape).sort();
  const actual = Object.keys(value).sort();
  return expected.length === actual.length && expected.every((key, index) => key === actual[index]);
}

function hasAllowedKeys(value: unknown, allowed: readonly string[]): boolean {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function validateJsonTree(value: unknown, depth = 0, budget = { nodes: 0 }): void {
  if (depth > 32 || ++budget.nodes > 100_000) throw new Error('Invalid board checkpoint bounds');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Invalid board checkpoint number');
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 20_000) throw new Error('Invalid board checkpoint array');
    for (const item of value) validateJsonTree(item, depth + 1, budget);
    return;
  }
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error('Invalid board checkpoint object');
  }
  const entries = Object.entries(value);
  if (entries.length > 128) throw new Error('Invalid board checkpoint object size');
  for (const [key, item] of entries) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error('Invalid board checkpoint key');
    }
    validateJsonTree(item, depth + 1, budget);
  }
}

function validPiece(value: unknown): boolean {
  return value === 'I' || value === 'O' || value === 'T' || value === 'S' ||
    value === 'Z' || value === 'J' || value === 'L';
}

function validPower(value: unknown): boolean {
  return POWER_IDS.includes(value as (typeof POWER_IDS)[number]);
}

function validBlueprint(value: unknown): boolean {
  return BLUEPRINT_IDS.includes(value as (typeof BLUEPRINT_IDS)[number]);
}

/** Checkpoints from before the lowest-row lock reset lack the field; resuming must not grant a reset. */
function withLowestRows(state: BoardStateCheckpoint): BoardStateCheckpoint {
  const pilots: unknown[] = isRecord(state) && Array.isArray(state.pilots) ? state.pilots : [];
  if (!pilots.some((pilot) => isRecord(pilot) && !('lowestRow' in pilot))) return state;
  return {
    ...state,
    pilots: pilots.map((pilot) => {
      if (!isRecord(pilot) || 'lowestRow' in pilot) return pilot;
      const active = pilot.active;
      const legal = isRecord(active) && validPiece(active.type) && Number.isInteger(active.rotation) &&
        (active.rotation as number) >= 0 && (active.rotation as number) <= 3 &&
        Number.isInteger(active.x) && Number.isInteger(active.y);
      return { ...pilot, lowestRow: legal ? bottomRow(active as unknown as ActivePiece) : 0 };
    }) as BoardStateCheckpoint['pilots'],
  };
}

/**
 * Deliberately without `local`. A snapshot may have been produced by the server, which
 * serves every seat and so calls them all remote; a client reading that flag would decide
 * it owns nothing. Ownership belongs to the config this device built, not to the frame.
 */
export type SnapshotPlayer = Omit<PlayerDescriptor, 'local' | 'config'>;

/**
 * One board, played by one or more pilots. Owns its state and delegates every rule to
 * the pure reducer, so determinism and replay survive the move to an object model.
 */
export class BoardSimulation {
  readonly id: string;

  private readonly mode: GameMode;
  private readonly config: BoardConfig;
  private readonly garbageOnLock: boolean;
  private readonly boardIndex: number;
  // Owned copies: presence changes during a match and must not reach back into the config.
  private readonly descriptors: PlayerDescriptor[];
  private state: BoardState;
  private pending = new Map<PlayerId, { actions: InputAction[]; budget: TickInputBudget }>();

  constructor(
    config: BoardConfig,
    mode: GameMode,
    seed: number,
    garbageOnLock = false,
    boardIndex = 0,
    blockGeometry: BlockGeometry = 'planar',
  ) {
    this.id = config.boardId;
    this.garbageOnLock = garbageOnLock;
    this.boardIndex = boardIndex;
    this.descriptors = config.players.map((player) => ({ ...player }));
    this.mode = mode;
    this.config = config;
    this.state = this.build(seed, blockGeometry);
  }

  private build(seed: number, blockGeometry: BlockGeometry = this.state?.blockGeometry ?? 'planar'): BoardState {
    return createBoardState({
      mode: this.mode,
      seed,
      garbageOnLock: this.garbageOnLock,
      boardIndex: this.boardIndex,
      blockGeometry,
      seats: this.config.players.map((player) =>
        player.config ? { playerId: player.id, config: player.config } : { playerId: player.id },
      ),
      ...(this.config.dimensions ? { dimensions: this.config.dimensions } : {}),
      ...(this.config.clearDelayTicks !== undefined
        ? { clearDelayTicks: this.config.clearDelayTicks }
        : {}),
      ...(this.config.powers !== undefined ? { powers: this.config.powers } : {}),
    });
  }

  enqueue(playerId: PlayerId, actions: readonly InputAction[]): readonly InputAction[] {
    if (actions.length === 0 || this.finished || !this.hasPlayer(playerId)) return [];

    const queued = this.pending.get(playerId) ?? { actions: [], budget: new TickInputBudget() };
    const accepted = actions.filter((action) => queued.budget.accept(action));
    queued.actions.push(...accepted);
    this.pending.set(playerId, queued);
    return accepted;
  }

  /** Advances exactly one tick, consuming any queued input. */
  advance(): readonly GameEvent[] {
    const inputs: PilotInput[] = [];
    for (const [playerId, { actions }] of this.pending) inputs.push({ playerId, actions });
    this.pending.clear();

    const result = tickBoard(this.state, inputs);
    this.state = result.state;
    return result.events;
  }

  snapshot(): BoardSnapshotView {
    return {
      ...toBoardSnapshot(this.state),
      boardId: this.id,
      players: this.descriptors.map(({ local: _local, config: _config, ...player }) => player),
    };
  }

  checkpoint(): BoardSimulationCheckpoint {
    const { mode: _mode, grid, ...state } = this.state;
    return structuredClone({
      version: 1 as const,
      boardId: this.id,
      state: { ...state, grid: { dimensions: { ...grid.dimensions }, cells: Array.from(grid.cells) } },
      players: this.descriptors,
      pending: [...this.pending].map(([playerId, queued]) => ({
        playerId,
        actions: [...queued.actions],
        budget: queued.budget.checkpoint(),
      })),
    });
  }

  restoreCheckpoint(checkpoint: BoardSimulationCheckpoint): void {
    validateJsonTree(checkpoint);
    if (!hasExactKeys(checkpoint, { version: true, boardId: true, state: true, players: true, pending: true }) ||
      checkpoint.version !== 1 || checkpoint.boardId !== this.id || !isRecord(checkpoint.state) ||
      !Array.isArray(checkpoint.players) || !Array.isArray(checkpoint.pending)) {
      throw new Error('Invalid board checkpoint');
    }
    const state = withLowestRows(checkpoint.state);
    const { mode: _mode, ...stateShape } = this.state;
    if (!hasExactKeys(state, stateShape) || !hasExactKeys(state.grid, { dimensions: true, cells: true }) ||
      !hasExactKeys(state.grid.dimensions, this.state.grid.dimensions) ||
      !hasExactKeys(state.bag, this.state.bag) || !hasExactKeys(state.bag.rng, this.state.bag.rng) ||
      !hasExactKeys(state.garbageRng, this.state.garbageRng) ||
      !hasExactKeys(state.powerRng, this.state.powerRng) ||
      !hasExactKeys(state.stats, this.state.stats) ||
      (this.mode.id === 'cosmic' ? !hasExactKeys(state.cosmic, this.state.cosmic!) : state.cosmic !== undefined) ||
      (this.mode.id === 'architect' ? !hasExactKeys(state.architect, this.state.architect!) : state.architect !== undefined)) {
      throw new Error('Invalid board checkpoint shape');
    }
    const expected = this.state.grid.dimensions;
    const dimensions = state.grid?.dimensions;
    if (!dimensions || dimensions.width !== expected.width || dimensions.height !== expected.height ||
      dimensions.visibleTop !== expected.visibleTop || dimensions.visibleHeight !== expected.visibleHeight ||
      !Array.isArray(state.grid.cells) || state.grid.cells.length !== expected.width * expected.height ||
      state.grid.cells.some((cell) => !Number.isInteger(cell) || cell < 0 || cell > 255)) {
      throw new Error('Invalid board checkpoint grid');
    }
    if (!Number.isSafeInteger(state.tick) || state.tick < 0 ||
      (state.status !== 'playing' && state.status !== 'gameOver') ||
      (state.endReason !== null && !['blockOut', 'lockOut', 'goalReached', 'timeUp'].includes(state.endReason)) ||
      (state.status === 'playing' && state.endReason !== null) ||
      (state.status === 'gameOver' && state.endReason === null) ||
      !Array.isArray(state.pilots) || state.pilots.length !== this.config.players.length ||
      !Array.isArray(state.bag?.queue) || state.bag.queue.length > 128 ||
      state.bag.queue.some((piece) => !validPiece(piece)) ||
      !Number.isInteger(state.clearDelay) || state.clearDelay < 0 || state.clearDelay > 100_000 ||
      state.clearDelayTicks !== this.state.clearDelayTicks || !Number.isInteger(state.clearDelayTicks) ||
      state.clearDelayTicks < 0 || state.clearDelayTicks > 100_000 || state.garbageOnLock !== this.garbageOnLock ||
      !Array.isArray(state.pendingClearRows) || state.pendingClearRows.length > expected.height ||
      state.pendingClearRows.some((row) => !Number.isInteger(row) || row < 0 || row >= expected.height) ||
      !Number.isInteger(state.garbageQueue) || state.garbageQueue < 0 || state.garbageQueue > 1_000_000 ||
      !Number.isInteger(state.onTopQueue) || state.onTopQueue < 0 || state.onTopQueue > 1_000_000 ||
      !Number.isInteger(state.nextChargeSlot) || state.nextChargeSlot < 1 || state.nextChargeSlot > 16 ||
      !Array.isArray(state.charges) || state.charges.length > 15 ||
      state.charges.some((charge) => !isRecord(charge) ||
        !hasExactKeys(charge, { slot: true, power: true, placementsLeft: true, ownerId: true }) ||
        !Number.isInteger(charge.slot) || charge.slot < 1 ||
        charge.slot > 15 || !validPower(charge.power) || !Number.isInteger(charge.placementsLeft) ||
        charge.placementsLeft < 0 || typeof charge.ownerId !== 'string') ||
      state.powers !== Boolean(this.config.powers) ||
      !Number.isInteger(state.bag?.rng?.seed) || state.bag.rng.seed < 0 || state.bag.rng.seed > 0xffffffff ||
      !Number.isInteger(state.garbageRng?.seed) || state.garbageRng.seed < 0 || state.garbageRng.seed > 0xffffffff ||
      !Number.isInteger(state.powerRng?.seed) || state.powerRng.seed < 0 || state.powerRng.seed > 0xffffffff) {
      throw new Error('Invalid board checkpoint state');
    }
    if (!hasExactKeys(state.stats, this.state.stats) ||
      Object.entries(state.stats).some(([key, count]) => key === 'backToBack'
        ? typeof count !== 'boolean'
        : !Number.isSafeInteger(count) || count < (key === 'combo' ? -1 : 0) || count > 1_000_000_000_000)) {
      throw new Error('Invalid board checkpoint statistics');
    }
    const numericFields = [
      state.outgoingAttack, state.outgoingOnTop, state.reversedFor, state.blindFor, state.hastedFor,
      state.driftingFor, state.quakingFor,
    ];
    const booleanFields = [
      state.outgoingReverse, state.outgoingBlackout, state.outgoingHaste, state.outgoingDrift,
      state.outgoingQuake, state.outgoingCargo,
    ];
    if (numericFields.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) ||
      booleanFields.some((value) => typeof value !== 'boolean')) {
      throw new Error('Invalid board checkpoint effects');
    }
    const pilotIds = new Set(this.config.players.map((player) => player.id));
    for (const [pilotIndex, pilot] of state.pilots.entries()) {
      const shapePilot = this.state.pilots[pilotIndex];
      const configuredPlayer = this.config.players[pilotIndex];
      if (!isRecord(pilot) || typeof pilot.playerId !== 'string' || pilot.playerId !== configuredPlayer?.id ||
        !pilotIds.delete(pilot.playerId) ||
        !shapePilot || !hasExactKeys(pilot, shapePilot) || !hasExactKeys(pilot.stats, shapePilot.stats) ||
        !hasExactKeys(pilot.config, shapePilot.config) ||
        !Array.isArray(pilot.queue) || pilot.queue.length > 128 ||
        pilot.queue.some((piece) => !isRecord(piece) || !validPiece(piece.type) ||
          (piece.power !== null && !validPower(piece.power)) ||
          !hasExactKeys(piece, piece.charge === undefined ? { type: true, power: true } :
            { type: true, power: true, charge: true }) ||
          (piece.charge !== undefined && (!Number.isInteger(piece.charge) || piece.charge < 1 || piece.charge > 15))) ||
        (pilot.hold !== null && !validPiece(pilot.hold)) ||
        (pilot.activeCharge !== 0 && (!Number.isInteger(pilot.activeCharge) || pilot.activeCharge < 1 || pilot.activeCharge > 15)) ||
        (pilot.holdCharge !== 0 && (!Number.isInteger(pilot.holdCharge) || pilot.holdCharge < 1 || pilot.holdCharge > 15)) ||
        !Object.values(pilot.stats).every((count) => Number.isSafeInteger(count) && count >= 0 && count <= 1_000_000_000_000) ||
        !Number.isInteger(pilot.lane) || pilot.lane < 0 || pilot.lane >= this.config.players.length ||
        !Number.isInteger(pilot.ghostY) || pilot.ghostY < -100 || pilot.ghostY > expected.height + 100 ||
        typeof pilot.holdLocked !== 'boolean' || typeof pilot.grounded !== 'boolean' ||
        typeof pilot.softDropping !== 'boolean' || typeof pilot.rotatedLast !== 'boolean' ||
        !Number.isInteger(pilot.spawnDropRows) || pilot.spawnDropRows < 0 || pilot.spawnDropRows > expected.height ||
        !Number.isInteger(pilot.lastKickIndex) || pilot.lastKickIndex < 0 || pilot.lastKickIndex > 10 ||
        !Number.isFinite(pilot.gravityAccum) || pilot.gravityAccum < 0 || pilot.gravityAccum > 1_000_000 ||
        !Number.isInteger(pilot.lockTimer) || pilot.lockTimer < 0 || pilot.lockTimer > 1_000_000 ||
        !Number.isInteger(pilot.lowestRow) || pilot.lowestRow < -100 || pilot.lowestRow > expected.height + 100 ||
        !isRecord(pilot.config) || !Number.isFinite(pilot.config.softDropMultiplier) || pilot.config.softDropMultiplier < 1 ||
        (pilot.config.rotationMode !== undefined && pilot.config.rotationMode !== 'srs' && pilot.config.rotationMode !== 'stable') ||
        (pilot.active !== null && (!isRecord(pilot.active) ||
          !hasExactKeys(pilot.active, { type: true, rotation: true, x: true, y: true }) || !validPiece(pilot.active.type) ||
          !Number.isInteger(pilot.active.rotation) || pilot.active.rotation < 0 || pilot.active.rotation > 3 ||
          !Number.isInteger(pilot.active.x) || Math.abs(pilot.active.x) > expected.width + 100 ||
          !Number.isInteger(pilot.active.y) || pilot.active.y < -100 || pilot.active.y > expected.height + 100))) {
        throw new Error('Invalid board checkpoint pilot');
      }
    }
    const debris = this.mode.id === 'cosmic' ? COSMIC_DEBRIS_CELL : -1;
    if (state.grid.cells.some((cell) => ((cell & 0x0f) > 8 && cell !== debris) ||
      ((cell >>> 4) > 0 && !state.charges.some((charge) => charge.slot === (cell >>> 4))))) {
      throw new Error('Invalid board checkpoint cell charge');
    }
    const chargeSlots = new Set<number>();
    if (state.charges.some((charge) => {
      if (!isRecord(charge) || chargeSlots.has(charge.slot as number)) return true;
      chargeSlots.add(charge.slot as number);
      return false;
    }) || state.pilots.some((pilot) => isRecord(pilot) &&
      ((pilot.activeCharge !== 0 && !chargeSlots.has(pilot.activeCharge as number)) ||
        (pilot.holdCharge !== 0 && !chargeSlots.has(pilot.holdCharge as number))))) {
      throw new Error('Invalid board checkpoint charge slots');
    }
    if (state.cosmic !== undefined && (!isRecord(state.cosmic) || !hasExactKeys(state.cosmic, this.state.cosmic!) ||
      !hasExactKeys(state.cosmic.rng, this.state.cosmic!.rng) ||
      !Number.isInteger(state.cosmic.rng?.seed) || state.cosmic.rng.seed < 0 || state.cosmic.rng.seed > 0xffffffff ||
      !Number.isSafeInteger(state.cosmic.nextWarningTick) || state.cosmic.nextWarningTick < 0 ||
      !Number.isSafeInteger(state.cosmic.sequence) || state.cosmic.sequence < 0 ||
      (state.cosmic.warning !== null && (!isRecord(state.cosmic.warning) ||
        !hasExactKeys(state.cosmic.warning, this.state.cosmic!.warning ?? {
          id: 0, kind: 'laser', cells: [], fromLeft: false, warningTick: 0, impactTick: 0,
        }) || !['laser', 'splash'].includes(state.cosmic.warning.kind) ||
        !Number.isSafeInteger(state.cosmic.warning.id) || state.cosmic.warning.id < 0 ||
        state.cosmic.warning.id > state.cosmic.sequence || typeof state.cosmic.warning.fromLeft !== 'boolean' ||
        !Number.isSafeInteger(state.cosmic.warning.warningTick) || !Number.isSafeInteger(state.cosmic.warning.impactTick) ||
        state.cosmic.warning.impactTick < state.cosmic.warning.warningTick ||
        !Array.isArray(state.cosmic.warning.cells) || state.cosmic.warning.cells.length > 16 ||
        state.cosmic.warning.cells.some((cell) => !isRecord(cell) || !hasExactKeys(cell, { x: true, y: true }) ||
          typeof cell.x !== 'number' || !Number.isInteger(cell.x) || cell.x < 0 || cell.x >= expected.width ||
          typeof cell.y !== 'number' || !Number.isInteger(cell.y) || cell.y < 0 || cell.y >= expected.height))))) {
      throw new Error('Invalid Cosmic checkpoint state');
    }
    if (state.architect !== undefined && (!isRecord(state.architect) ||
      !hasExactKeys(state.architect, this.state.architect!) || !Array.isArray(state.architect.remaining) ||
      !validBlueprint(state.architect.current) || state.architect.remaining.length > 9 ||
      state.architect.remaining.some((blueprint) => !validBlueprint(blueprint)) ||
      new Set(state.architect.remaining).size !== state.architect.remaining.length ||
      !hasExactKeys(state.architect.rng, this.state.architect!.rng) ||
      !Number.isInteger(state.architect.rng?.seed) ||
      state.architect.rng.seed < 0 || state.architect.rng.seed > 0xffffffff ||
      !Number.isSafeInteger(state.architect.progress) || state.architect.progress < 0 || state.architect.progress > 1_000_000 ||
      !Number.isSafeInteger(state.architect.activatedAtTick) || state.architect.activatedAtTick < 0 ||
      state.architect.activatedAtTick > state.tick || !Number.isInteger(state.architect.completed) ||
      state.architect.completed < 0 || state.architect.completed > state.tick * this.config.players.length ||
      !Number.isSafeInteger(state.architect.expired) || state.architect.expired < 0 || state.architect.expired > state.tick ||
      (state.architect.lastCompletion !== null && (!isRecord(state.architect.lastCompletion) ||
        !hasExactKeys(state.architect.lastCompletion, { blueprint: true, reward: true, tick: true }) ||
        !validBlueprint(state.architect.lastCompletion.blueprint) || !Number.isSafeInteger(state.architect.lastCompletion.reward) ||
        state.architect.lastCompletion.reward < 0 || state.architect.lastCompletion.reward > 1000 ||
        !Number.isSafeInteger(state.architect.lastCompletion.tick) || state.architect.lastCompletion.tick < 0 ||
        state.architect.lastCompletion.tick > state.tick)) ||
      (state.architect.lastExpiry !== null && (!isRecord(state.architect.lastExpiry) ||
        !hasExactKeys(state.architect.lastExpiry, { blueprint: true, penalty: true, tick: true }) ||
        !validBlueprint(state.architect.lastExpiry.blueprint) || state.architect.lastExpiry.penalty !== EXPIRY_PENALTY ||
        !Number.isSafeInteger(state.architect.lastExpiry.tick) || state.architect.lastExpiry.tick < 0 ||
        state.architect.lastExpiry.tick > state.tick)))) {
      throw new Error('Invalid Architect checkpoint state');
    }
    const expectedPlayerIds = new Set(this.config.players.map((player) => player.id));
    const players = checkpoint.players;
    if (players.length !== this.config.players.length || players.some((player, index) => {
      const original = this.config.players[index];
      return !isRecord(player) || player.id !== original?.id || player.seat !== original.seat ||
        !hasAllowedKeys(player, ['id', 'name', 'local', 'seat', 'connected', 'ping', 'bot', 'substituteBot', 'botAssisted', 'config']) ||
        player.name !== original.name || player.local !== original.local ||
        JSON.stringify(player.bot) !== JSON.stringify(original.bot) ||
        JSON.stringify(player.config) !== JSON.stringify(original.config) ||
        (player.connected !== undefined && typeof player.connected !== 'boolean') ||
        (player.ping !== undefined && (!Number.isFinite(player.ping) || player.ping < 0 || player.ping > 60_000)) ||
        (player.botAssisted !== undefined && typeof player.botAssisted !== 'boolean') ||
        (player.substituteBot !== undefined && (!isRecord(player.substituteBot) ||
          player.substituteBot.difficulty !== 'normal' ||
          (player.substituteBot.kind !== undefined && typeof player.substituteBot.kind !== 'string'))) ||
        !expectedPlayerIds.delete(player.id);
    }) || expectedPlayerIds.size > 0 || pilotIds.size > 0) throw new Error('Invalid board checkpoint players');

    const pending = new Map<PlayerId, { actions: InputAction[]; budget: TickInputBudget }>();
    for (const queued of checkpoint.pending) {
      if (!isRecord(queued) || !hasExactKeys(queued, { playerId: true, actions: true, budget: true }) ||
        typeof queued.playerId !== 'string' ||
        !this.config.players.some((player) => player.id === queued.playerId) ||
        pending.has(queued.playerId) || !Array.isArray(queued.actions) ||
        queued.actions.length > 240 || queued.actions.some((action) => !INPUT_ACTIONS.includes(action)) ||
        !hasExactKeys(queued.budget, { actions: true, hardDropped: true }) || queued.budget.actions !== queued.actions.length ||
        queued.budget.hardDropped !== queued.actions.includes('hardDrop')) {
        throw new Error('Invalid board checkpoint pending input');
      }
      pending.set(queued.playerId, {
        actions: [...queued.actions],
        budget: TickInputBudget.restore(queued.budget),
      });
    }

    this.descriptors.splice(0, this.descriptors.length, ...structuredClone(players));
    this.pending = pending;
    this.state = {
      ...state,
      grid: { dimensions: { ...dimensions }, cells: Uint8Array.from(state.grid.cells) },
      mode: this.mode,
    };
  }

  get players(): readonly PlayerDescriptor[] {
    return this.descriptors;
  }

  /** An online player who drops keeps their seat and their board; only the badge changes. */
  setConnected(playerId: PlayerId, connected: boolean): void {
    const player = this.descriptors.find((entry) => entry.id === playerId);
    if (player) player.connected = connected;
  }

  setSubstitute(playerId: PlayerId, active: boolean): void {
    const player = this.descriptors.find((entry) => entry.id === playerId);
    if (!player || player.bot) return;
    if (active) {
      player.substituteBot = { difficulty: 'normal' };
      player.botAssisted = true;
    } else delete player.substituteBot;
  }

  setPing(playerId: PlayerId, ping: number): void {
    const player = this.descriptors.find((entry) => entry.id === playerId);
    if (player) player.ping = ping;
  }

  reset(seed: number): void {
    this.state = this.build(seed);
    this.pending.clear();
  }

  hasPlayer(playerId: PlayerId): boolean {
    return this.config.players.some((player) => player.id === playerId);
  }

  /** Takes the attack produced since the last call, so the match can route it once. */
  drainOutgoingAttack(): Attack {
    const attack: Attack = {
      standard: this.state.outgoingAttack,
      onTop: this.state.outgoingOnTop,
      reverse: this.state.outgoingReverse,
      blackout: this.state.outgoingBlackout,
      haste: this.state.outgoingHaste,
      drift: this.state.outgoingDrift,
      quake: this.state.outgoingQuake,
      cargo: this.state.outgoingCargo,
    };
    if (
      attack.standard > 0 ||
      attack.onTop > 0 ||
      attack.reverse ||
      attack.blackout ||
      attack.haste ||
      attack.drift ||
      attack.quake ||
      attack.cargo
    ) {
      this.state = {
        ...this.state,
        outgoingAttack: 0,
        outgoingOnTop: 0,
        outgoingReverse: false,
        outgoingBlackout: false,
        outgoingHaste: false,
        outgoingDrift: false,
        outgoingQuake: false,
        outgoingCargo: false,
      };
    }
    return attack;
  }

  /** Called only once the match has found surviving targets for this attack. */
  recordGarbageSent(lines: number): void {
    this.state = {
      ...this.state,
      stats: { ...this.state.stats, garbageSent: this.state.stats.garbageSent + lines },
    };
  }

  receiveGarbage(lines: number, onTop = 0): void {
    if (this.finished) return;
    if (lines <= 0 && onTop <= 0) return;
    this.state = {
      ...this.state,
      garbageQueue: this.state.garbageQueue + Math.max(0, lines),
      onTopQueue: this.state.onTopQueue + Math.max(0, onTop),
      stats: {
        ...this.state.stats,
        garbageReceived: this.state.stats.garbageReceived + Math.max(0, lines) + Math.max(0, onTop),
      },
    };
  }

  /** Refreshed rather than extended, so two in a row cannot compound into a long spell. */
  receiveReverse(placements: number): void {
    if (this.finished || placements <= 0) return;
    this.state = { ...this.state, reversedFor: placements };
  }

  receiveBlackout(placements: number): void {
    if (this.finished || placements <= 0) return;
    this.state = { ...this.state, blindFor: placements };
  }

  /** Through the reducer, which rescales gravity banked against the slower interval. */
  receiveHaste(placements: number): void {
    if (this.finished || placements <= 0) return;
    this.state = applyHaste(this.state, placements);
  }

  receiveDrift(placements: number): void {
    if (this.finished || placements <= 0) return;
    this.state = { ...this.state, driftingFor: placements };
  }

  receiveQuake(placements: number): void {
    if (this.finished || placements <= 0) return;
    this.state = { ...this.state, quakingFor: placements };
  }

  /** Through the reducer, which rewrites the queue without disturbing the shared bag. */
  receiveCargo(pieces: number): void {
    if (this.finished || pieces <= 0) return;
    this.state = applyCargo(this.state, pieces);
  }

  get reversedFor(): number {
    return this.state.reversedFor;
  }

  get blindFor(): number {
    return this.state.blindFor;
  }

  get hastedFor(): number {
    return this.state.hastedFor;
  }

  get driftingFor(): number {
    return this.state.driftingFor;
  }

  get quakingFor(): number {
    return this.state.quakingFor;
  }

  get pendingGarbage(): number {
    return this.state.garbageQueue;
  }

  get pendingOnTop(): number {
    return this.state.onTopQueue;
  }

  get status(): GameStatus {
    return this.state.status;
  }

  get stats(): Stats {
    return this.state.stats;
  }

  get finished(): boolean {
    return this.state.status !== 'playing';
  }

  /** Topped out. Distinct from `finished`, which also covers finishing a run. */
  get eliminated(): boolean {
    return this.finished && isEliminationReason(this.state.endReason);
  }

  /** Reached the mode's line goal or ran out the clock. */
  get completed(): boolean {
    return this.finished && !isEliminationReason(this.state.endReason);
  }

  get endReason(): EndReason | null {
    return this.state.endReason;
  }

  /** Lines this board has sent to opponents. War mode will consume this. */
  get attackSent(): number {
    return this.state.stats.attackSent;
  }
}
