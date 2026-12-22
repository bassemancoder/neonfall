import { TickInputBudget, type InputAction } from './actions';
import { cloneBag } from './bag';
import {
  absoluteCells,
  adaptiveSpawnPosition,
  chargesInRows,
  clearRows,
  collides,
  dropDistance,
  findFullRows,
  isGridEmpty,
  lockCells,
  MAX_CHARGE_SLOT,
  rotateColumnsLeft,
  stripCharge,
} from './board';
import type { GameEvent } from './events';
import { advanceCosmic } from './cosmic';
import { advanceArchitect, architectExpired, cloneArchitectState, expireArchitect } from './architect';
import { attackLines, dropOnTop, insertGarbage, shakeTopRows } from './garbage';
import {
  CHARGE_PLACEMENTS,
  HASTE_LEVELS,
  PURGE_ROWS,
  QUAKE_ATTACK_LINES,
  QUAKE_ROWS,
  type PowerId,
} from './powers';
import { spawnPosition } from './pieces';
import {
  PROJECTED_SPAWN_ORIENTATION,
  projectedPlanarRotation,
} from './projected3d';
import { turnProjectedPiece, type ProjectedTurn } from './projectedTurn';
import {
  detectTSpin,
  HARD_DROP_POINTS_PER_CELL,
  isDifficult,
  scoreClear,
  SOFT_DROP_POINTS_PER_CELL,
  type TSpin,
} from './scoring';
import { applyKick, kicksFor, rotationOrigin, targetRotation, type RotationDirection } from './srs';
import {
  gravityTicks,
  LOCK_DELAY_TICKS,
  softDropTicks,
} from './timing';
import { drawQueued, type BoardState } from './state';
import type { ActivePiece, EndReason, Charge, PilotState, PlayerId, QueuedPiece, Stats } from './types';

export interface PilotInput {
  playerId: PlayerId;
  actions: readonly InputAction[];
}

export interface BoardTickResult {
  state: BoardState;
  events: GameEvent[];
}

/** Copies every field a tick may mutate so the caller's state is never touched. */
function draftOf(state: BoardState): BoardState {
  return {
    ...state,
    pilots: state.pilots.map((pilot) => ({
      ...pilot,
      active: pilot.active ? { ...pilot.active } : null,
      queue: pilot.queue.map((entry) => ({ ...entry })),
      stats: { ...pilot.stats },
    })),
    charges: state.charges.map((charge) => ({ ...charge })),
    stats: { ...state.stats },
    bag: cloneBag(state.bag),
    garbageRng: { ...state.garbageRng },
    powerRng: { ...state.powerRng },
    ...(state.cosmic ? {
      cosmic: { ...state.cosmic, rng: { ...state.cosmic.rng } },
    } : {}),
    ...(state.architect ? { architect: cloneArchitectState(state.architect) } : {}),
  };
}

/**
 * Takes the next free slot, reusing any the board has finished with. Running out simply
 * means no charge: a lost power is survivable, a slot collision would not be.
 */
function openCharge(draft: BoardState, power: PowerId, ownerId: PlayerId): number {
  const taken = new Set(draft.charges.map((charge) => charge.slot));
  let slot = 0;
  for (let candidate = 1; candidate <= MAX_CHARGE_SLOT; candidate++) {
    if (taken.has(candidate)) continue;
    slot = candidate;
    break;
  }
  if (slot === 0) return 0;

  draft.charges.push({ slot, power, placementsLeft: CHARGE_PLACEMENTS, ownerId });
  return slot;
}

export function chargeOf(draft: BoardState, slot: number): Charge | undefined {
  return draft.charges.find((charge) => charge.slot === slot);
}

/** Drops a charge and scrubs its slot off the board, leaving the blocks behind. */
function dropCharge(draft: BoardState, slot: number): void {
  draft.charges = draft.charges.filter((charge) => charge.slot !== slot);
  draft.grid = stripCharge(draft.grid, slot);
  for (const pilot of draft.pilots) {
    if (pilot.activeCharge === slot) pilot.activeCharge = 0;
    if (pilot.holdCharge === slot) pilot.holdCharge = 0;
  }
}

/**
 * Ages every charge but the one that just landed, which is what makes the life span read
 * as "four other placements" whether the charge is flying, held or already in the stack.
 */
function agePlacements(draft: BoardState, events: GameEvent[], exempt: number): void {
  for (const charge of draft.charges) {
    if (charge.slot === exempt) continue;
    charge.placementsLeft--;
  }

  for (const charge of [...draft.charges]) {
    if (charge.placementsLeft > 0) continue;
    events.push({ kind: 'powerFaded', playerId: charge.ownerId, power: charge.power });
    dropCharge(draft, charge.slot);
  }
}

function endGame(draft: BoardState, events: GameEvent[], reason: EndReason): void {
  draft.status = 'gameOver';
  draft.endReason = reason;
  events.push({ kind: 'gameOver', playerId: null, reason });
}

/**
 * Records what a clear was, rather than only what it paid. Nothing here is ever read back
 * by a rule, so these counters can grow without changing how a game plays.
 *
 * A clear bigger than four lines is possible when garbage completes rows that were waiting,
 * and it is counted as a four-line clear for the same reason it is paid as one.
 */
function countClear(
  stats: Stats,
  lines: number,
  tSpin: TSpin,
  perfectClear: boolean,
  combo: number,
): void {
  if (tSpin === 'none') {
    if (lines === 1) stats.singles++;
    else if (lines === 2) stats.doubles++;
    else if (lines === 3) stats.triples++;
    else if (lines >= 4) stats.fourLineClears++;
  } else {
    stats.tSpins++;
    // Only a full spin earns the named clears; a mini is counted in the total alone.
    if (tSpin === 'full') {
      if (lines === 1) stats.tSpinSingles++;
      else if (lines === 2) stats.tSpinDoubles++;
      else if (lines === 3) stats.tSpinTriples++;
    }
  }

  if (perfectClear) stats.perfectClears++;
  stats.maxCombo = Math.max(stats.maxCombo, combo);

  // Consecutive difficult clears, counting the first as one.
  stats.backToBackChain = isDifficult(lines, tSpin) ? stats.backToBackChain + 1 : 0;
  stats.maxBackToBack = Math.max(stats.maxBackToBack, stats.backToBackChain);
}

function nextPiece(draft: BoardState, pilot: PilotState): QueuedPiece {
  const piece = pilot.queue.shift() ?? drawQueued(draft.bag, draft.powerRng, draft.powers);
  pilot.queue.push(drawQueued(draft.bag, draft.powerRng, draft.powers));
  return piece;
}

function spawn(
  draft: BoardState,
  events: GameEvent[],
  pilot: PilotState,
  forced: QueuedPiece | null = null,
): void {
  const queued = forced ?? nextPiece(draft, pilot);
  const type = queued.type;
  const laneCount = draft.pilots.length;
  const original = spawnPosition(type, draft.grid.dimensions, pilot.lane, laneCount);
  const { x, y } = adaptiveSpawnPosition(draft.grid, type, pilot.lane, laneCount);

  pilot.active = {
    type,
    rotation: 0,
    x,
    y,
    ...(draft.blockGeometry === 'projected3d' ? { projectedOrientation: PROJECTED_SPAWN_ORIENTATION } : {}),
  };
  pilot.spawnDropRows = y - original.y;
  // A power is inert in the preview; leaving it is what starts the clock.
  pilot.activeCharge =
    queued.charge ?? (queued.power ? openCharge(draft, queued.power, pilot.playerId) : 0);
  pilot.gravityAccum = 0;
  pilot.lockTimer = 0;
  pilot.lowestRow = bottomRow(pilot.active);
  pilot.grounded = false;
  pilot.rotatedLast = false;
  pilot.lastKickIndex = 0;
  // A soft drop never carries into the next piece; the input layer re-asserts it if held.
  pilot.softDropping = false;
  events.push({ kind: 'spawn', playerId: pilot.playerId, piece: type });

  if (collides(draft.grid, type, 0, x, y, pilot.active.projectedOrientation)) {
    endGame(draft, events, 'blockOut');
  }
}

export function bottomRow(active: ActivePiece): number {
  let bottom = -Infinity;
  for (const cell of absoluteCells(active.type, active.rotation, active.x, active.y, active.projectedOrientation)) {
    if (cell.y > bottom) bottom = cell.y;
  }
  return bottom;
}

function tryMove(draft: BoardState, pilot: PilotState, dx: number, dy: number): boolean {
  const active = pilot.active;
  if (!active) return false;
  if (collides(
    draft.grid,
    active.type,
    active.rotation,
    active.x + dx,
    active.y + dy,
    active.projectedOrientation,
  )) {
    return false;
  }
  active.x += dx;
  active.y += dy;
  if (dy > 0) pilot.spawnDropRows = 0;
  return true;
}

function rotate(
  draft: BoardState,
  events: GameEvent[],
  pilot: PilotState,
  direction: RotationDirection,
): void {
  const active = pilot.active;
  if (!active) return;

  if (active.projectedOrientation !== undefined) {
    projectedTurn(draft, events, pilot, direction);
    return;
  }

  const from = active.rotation;
  const to = targetRotation(from, direction);
  const kicks = kicksFor(active.type, from, to);
  const origin = rotationOrigin(active, to, pilot.config.rotationMode);

  for (let i = 0; i < kicks.length; i++) {
    const kicked = applyKick(origin.x, origin.y, kicks[i] as { x: number; y: number });
    if (collides(draft.grid, active.type, to, kicked.x, kicked.y)) continue;

    if (kicked.y > origin.y) pilot.spawnDropRows = 0;
    active.rotation = to;
    active.x = kicked.x;
    active.y = kicked.y;
    pilot.rotatedLast = true;
    pilot.lastKickIndex = i;
    events.push({ kind: 'rotate', playerId: pilot.playerId, kicked: i > 0 });
    return;
  }
}

function projectedTurn(draft: BoardState, events: GameEvent[], pilot: PilotState, turn: ProjectedTurn): void {
  const active = pilot.active;
  if (!active || active.projectedOrientation === undefined) return;

  const result = turnProjectedPiece(
    draft.grid,
    { ...active, projectedOrientation: active.projectedOrientation },
    turn,
    pilot.config.rotationMode,
  );
  if (!result) return;
  if (result.kickedDown) pilot.spawnDropRows = 0;
  active.projectedOrientation = result.projectedOrientation;
  active.rotation = result.rotation;
  active.x = result.x;
  active.y = result.y;
  pilot.rotatedLast = true;
  pilot.lastKickIndex = result.kickIndex;
  events.push({ kind: 'rotate', playerId: pilot.playerId, kicked: result.kickIndex > 0 });
}

function hold(draft: BoardState, events: GameEvent[], pilot: PilotState): void {
  const active = pilot.active;
  if (!active || pilot.holdLocked) return;

  const previous = pilot.hold;
  const previousCharge = pilot.holdCharge;
  pilot.hold = active.type;
  // The charge follows the piece into the hold slot, where it keeps ageing.
  pilot.holdCharge = pilot.activeCharge;
  pilot.holdLocked = true;
  draft.stats.holds++;
  events.push({ kind: 'hold', playerId: pilot.playerId, piece: active.type });
  spawn(
    draft,
    events,
    pilot,
    previous ? { type: previous, power: null, charge: previousCharge } : null,
  );
}

function resolveClear(draft: BoardState, events: GameEvent[]): void {
  draft.grid = clearRows(draft.grid, draft.pendingClearRows);
  draft.pendingClearRows = [];

  applyPendingGarbage(draft, events);
  settleQuake(draft);

  for (const pilot of draft.pilots) {
    if (!pilot.active && draft.status === 'playing') spawn(draft, events, pilot);
  }
}

/** Team War lifts active teammates with the stack; other variants wait between pieces. */
function applyPendingGarbage(draft: BoardState, events: GameEvent[]): void {
  if (draft.garbageQueue <= 0 && draft.onTopQueue <= 0) return;
  if (!draft.garbageOnLock && draft.pilots.some((pilot) => pilot.active !== null)) return;

  const lines = draft.garbageQueue;
  if (lines > 0) {
    draft.garbageQueue = 0;
    if (draft.garbageOnLock) {
      const overflowed = draft.grid.cells.slice(0, lines * draft.grid.dimensions.width)
        .some((cell) => cell !== 0) || draft.pilots.some((pilot) => {
          const active = pilot.active;
          return active !== null && absoluteCells(
            active.type, active.rotation, active.x, active.y, active.projectedOrientation,
          )
            .some((cell) => cell.y < lines);
        });
      if (overflowed) {
        endGame(draft, events, 'blockOut');
        return;
      }
      for (const pilot of draft.pilots) {
        if (!pilot.active) continue;
        pilot.active.y -= lines;
        pilot.lowestRow -= lines;
      }
    }
    draft.grid = insertGarbage(draft.grid, lines, draft.garbageRng);
    events.push({ kind: 'garbage', playerId: null, lines });
  }

  const onTop = draft.onTopQueue;
  if (onTop > 0) {
    draft.onTopQueue = 0;
    const result = dropOnTop(draft.grid, onTop, draft.garbageRng);
    draft.grid = result.grid;
    events.push({ kind: 'garbage', playerId: null, lines: onTop });
    // Buried past the ceiling: there is no room left to place anything.
    if (result.overflowed) endGame(draft, events, 'blockOut');
  }
}

/**
 * Runs once a placement has fully settled. It sits after the garbage rather than in
 * lockPiece with the other countdowns, so the shake churns whatever has just landed.
 */
function settleQuake(draft: BoardState): void {
  if (draft.quakingFor <= 0) return;
  draft.quakingFor--;
  draft.grid = shakeTopRows(draft.grid, QUAKE_ROWS, draft.garbageRng);
}

function lockPiece(draft: BoardState, events: GameEvent[], pilot: PilotState): void {
  const active = pilot.active;
  if (!active) return;

  /*
   * Coop lets pieces fly through each other, so two pilots can be sharing cells when one
   * of them locks. Settling into the stack is the moment that stops being harmless: the
   * cells would be written over each other and both pieces would come out folded into
   * one. Rising until the piece fits keeps every cell it started with.
   */
  while (collides(
    draft.grid, active.type, active.rotation, active.x, active.y, active.projectedOrientation,
  )) {
    active.y--;
  }

  const spinRotation = active.projectedOrientation === undefined
    ? active.rotation
    : projectedPlanarRotation(active.type, active.projectedOrientation);
  const tSpin: TSpin =
    active.type === 'T' && spinRotation !== null
      ? detectTSpin(
          draft.grid,
          spinRotation,
          active.x,
          active.y,
          pilot.rotatedLast,
          pilot.lastKickIndex,
        )
      : 'none';

  const cells = absoluteCells(
    active.type, active.rotation, active.x, active.y, active.projectedOrientation,
  );
  const landed = pilot.activeCharge;
  draft.grid = lockCells(
    draft.grid,
    active.type,
    active.rotation,
    active.x,
    active.y,
    landed,
    active.projectedOrientation,
  );
  draft.stats.piecesPlaced++;
  pilot.stats.piecesPlaced++;
  pilot.holdLocked = false;
  pilot.active = null;
  pilot.spawnDropRows = 0;
  pilot.activeCharge = 0;
  events.push({ kind: 'lock', playerId: pilot.playerId, cells });
  agePlacements(draft, events, landed);
  // Their own placements are what wear a Reverse off, so it is counted here.
  if (draft.reversedFor > 0) draft.reversedFor--;
  if (draft.blindFor > 0) draft.blindFor--;
  if (draft.hastedFor > 0) draft.hastedFor--;
  if (draft.driftingFor > 0) {
    draft.driftingFor--;
    draft.grid = rotateColumnsLeft(draft.grid);
  }

  if (cells.every((cell) => cell.y < draft.grid.dimensions.visibleTop)) {
    endGame(draft, events, 'lockOut');
    return;
  }

  const rows = findFullRows(draft.grid);
  const clearedGrid = clearRows(draft.grid, rows);
  const perfectClear = rows.length > 0 && isGridEmpty(clearedGrid);

  if (draft.architect) {
    const advanced = advanceArchitect(draft.architect, {
      lines: rows.length, tSpin, perfectClear, settledGrid: clearedGrid,
    }, draft.stats.elapsedTicks);
    draft.architect = advanced.state;
    draft.stats.score += advanced.reward;
    pilot.stats.score += advanced.reward;
    if (advanced.reward > 0) {
      events.push({
        kind: 'blueprintComplete',
        playerId: pilot.playerId,
        blueprint: advanced.state.lastCompletion!.blueprint,
        reward: advanced.reward,
      });
    }
  }

  if (rows.length === 0) {
    if (tSpin !== 'none') {
      const bonus = scoreClear({
        lines: 0,
        tSpin,
        perfectClear: false,
        combo: -1,
        backToBack: draft.stats.backToBack,
        level: draft.stats.level,
      });
      draft.stats.score += bonus;
      pilot.stats.score += bonus;
      // A spin that cleared nothing is still a spin, and still worth having found.
      draft.stats.tSpins++;
    }
    draft.stats.combo = -1;
    if (draft.status === 'playing') {
      applyPendingGarbage(draft, events);
      settleQuake(draft);
      if (draft.status === 'playing') spawn(draft, events, pilot);
    }
    return;
  }

  const combo = draft.stats.combo + 1;
  const wasBackToBack = draft.stats.backToBack;

  // Read before the rows go, since firing a power depends on what was sitting in them.
  const fired = chargesInRows(draft.grid, rows)
    .map((slot) => chargeOf(draft, slot))
    .filter((charge): charge is Charge => charge !== undefined);

  const gained = scoreClear({
    lines: rows.length,
    tSpin,
    perfectClear,
    combo,
    backToBack: wasBackToBack,
    level: draft.stats.level,
  });
  const attack = attackLines(rows.length, tSpin, combo, wasBackToBack, perfectClear);

  /*
   * Powers resolve here rather than at spawn or lock, because a charge only ever pays out
   * by going out on a cleared line. Rows purged as a result never fire a second power:
   * one clear, one round of effects, so a chain cannot run away.
   */
  const purged = new Set<number>();
  let onTop = 0;
  /** Lines a power sends in its own right, rather than out of what the clear was worth. */
  let fixed = 0;
  // Dump, Reverse, Blackout, Haste and Quake each stand in for the attack.
  let replaced = false;

  for (const charge of fired) {
    events.push({ kind: 'powerFired', playerId: charge.ownerId, power: charge.power });
    draft.stats.powersFired++;

    if (charge.power === 'dump') {
      // The clear's full worth: a perfect clear or T-spin must not shrink to its row count.
      onTop += Math.max(attack, rows.length);
      replaced = true;
    } else if (charge.power === 'reverse') {
      draft.outgoingReverse = true;
      replaced = true;
    } else if (charge.power === 'blackout') {
      draft.outgoingBlackout = true;
      replaced = true;
    } else if (charge.power === 'haste') {
      draft.outgoingHaste = true;
      replaced = true;
    } else if (charge.power === 'drift') {
      // Alone among the afflictions it keeps the attack, since it can never finish anyone.
      draft.outgoingDrift = true;
    } else if (charge.power === 'quake') {
      draft.outgoingQuake = true;
      fixed += QUAKE_ATTACK_LINES;
      replaced = true;
    } else if (charge.power === 'cargo') {
      draft.outgoingCargo = true;
      replaced = true;
    } else if (charge.power === 'purge') {
      const anchor = Math.max(...rows);
      for (let step = 1; step <= PURGE_ROWS; step++) {
        const y = anchor + step;
        if (y < draft.grid.dimensions.height && !rows.includes(y)) purged.add(y);
      }
    }
    dropCharge(draft, charge.slot);
  }

  const standard = (replaced ? 0 : attack) + fixed;
  const outgoing = standard + onTop;

  // Outgoing attack cancels anything still queued against this board before it is sent.
  const cancelled = Math.min(outgoing, draft.garbageQueue);
  draft.garbageQueue -= cancelled;
  const sent = outgoing - cancelled;
  const sentOnTop = Math.min(sent, onTop);
  draft.outgoingAttack += sent - sentOnTop;
  draft.outgoingOnTop += sentOnTop;

  draft.stats.score += gained;
  draft.stats.attackSent += outgoing;
  draft.stats.lines += rows.length;
  draft.stats.combo = combo;
  draft.stats.backToBack = isDifficult(rows.length, tSpin);

  countClear(draft.stats, rows.length, tSpin, perfectClear, combo);

  pilot.stats.score += gained;
  pilot.stats.attackSent += outgoing;
  pilot.stats.lines += rows.length;

  events.push({
    kind: 'lineClear',
    playerId: pilot.playerId,
    rows,
    tSpin,
    backToBack: wasBackToBack,
    combo,
    perfectClear,
  });

  const level = draft.mode.levelFor(draft.stats.lines);
  if (level !== draft.stats.level) {
    draft.stats.level = level;
    events.push({ kind: 'levelUp', playerId: null, level });
  }

  // Purged rows ride along with the clear, so they collapse without scoring.
  draft.pendingClearRows = [...new Set([...rows, ...purged])].sort((a, b) => a - b);

  // Normal games resolve immediately; effects have their own presentation lifetime.
  if (draft.clearDelayTicks === 0) resolveClear(draft, events);
  else draft.clearDelay = draft.clearDelayTicks;
}

function hardDrop(draft: BoardState, events: GameEvent[], pilot: PilotState): void {
  const active = pilot.active;
  if (!active) return;

  const distance = dropDistance(
    draft.grid, active.type, active.rotation, active.x, active.y, active.projectedOrientation,
  );
  active.y += distance;
  const points = (distance + pilot.spawnDropRows) * HARD_DROP_POINTS_PER_CELL;
  pilot.spawnDropRows = 0;
  draft.stats.score += points;
  pilot.stats.score += points;
  if (distance > 0) pilot.rotatedLast = false;

  events.push({
    kind: 'hardDrop',
    playerId: pilot.playerId,
    distance,
    cells: absoluteCells(
      active.type, active.rotation, active.x, active.y, active.projectedOrientation,
    ),
  });
  lockPiece(draft, events, pilot);
}

function applyInput(
  draft: BoardState,
  events: GameEvent[],
  pilot: PilotState,
  action: InputAction,
): void {
  if (draft.status !== 'playing' || draft.clearDelay > 0) return;

  switch (action) {
    case 'moveLeft':
    case 'moveRight': {
      // Reverse is applied here, in the engine, so the server owns it and touch drag
      // reverses with the keys rather than needing its own handling.
      const wantsLeft = action === 'moveLeft';
      const goesLeft = draft.reversedFor > 0 ? !wantsLeft : wantsLeft;
      if (tryMove(draft, pilot, goesLeft ? -1 : 1, 0)) {
        pilot.rotatedLast = false;
        events.push({ kind: 'move', playerId: pilot.playerId });
      }
      break;
    }
    /** One cell down, so a drag can position the piece as precisely as it does sideways. */
    case 'moveDown': {
      if (tryMove(draft, pilot, 0, 1)) {
        pilot.rotatedLast = false;
        pilot.gravityAccum = 0;
        draft.stats.score += SOFT_DROP_POINTS_PER_CELL;
        pilot.stats.score += SOFT_DROP_POINTS_PER_CELL;
        events.push({ kind: 'softDrop', playerId: pilot.playerId, cells: 1 });
      }
      break;
    }
    case 'rotateCw':
      rotate(draft, events, pilot, 'cw');
      break;
    case 'rotateCcw':
      rotate(draft, events, pilot, 'ccw');
      break;
    case 'rotateFlip':
      rotate(draft, events, pilot, 'flip');
      break;
    case 'tilt':
      projectedTurn(draft, events, pilot, 'tilt');
      break;
    case 'softDropStart':
      retimeGravity(draft, pilot, true);
      break;
    case 'softDropStop':
      retimeGravity(draft, pilot, false);
      break;
    case 'hardDrop':
      hardDrop(draft, events, pilot);
      break;
    case 'hold':
      hold(draft, events, pilot);
      break;
  }
}

function cellTicks(draft: BoardState, pilot: PilotState, softDropping: boolean): number {
  // Haste lifts the whole board's gravity, soft drop along with it.
  const level = draft.stats.level + (draft.hastedFor > 0 ? HASTE_LEVELS : 0);

  return softDropping
    ? softDropTicks(level, pilot.config.softDropMultiplier)
    : gravityTicks(level);
}

/**
 * Raising gravity mid-piece shortens the interval, so progress banked toward the next cell
 * must be rescaled with it or the piece falls several rows the instant Haste lands.
 */
export function applyHaste(state: BoardState, placements: number): BoardState {
  const before = state.pilots.map((pilot) => cellTicks(state, pilot, pilot.softDropping));
  const draft = draftOf(state);
  draft.hastedFor = placements;

  draft.pilots.forEach((pilot, index) => {
    const prior = before[index] as number;
    if (prior <= 0) return;
    const after = cellTicks(draft, pilot, pilot.softDropping);
    pilot.gravityAccum = Math.min((pilot.gravityAccum * after) / prior, after);
  });

  return draft;
}

/**
 * Loads squares into the front of every queue on this board. Nothing is drawn from the bag:
 * the entries being overwritten had already been dealt, so the shared sequence keeps its
 * place and every board is back on the same pieces once the delivery has been placed.
 */
export function applyCargo(state: BoardState, count: number): BoardState {
  if (count <= 0) return state;

  const draft = draftOf(state);
  for (const pilot of draft.pilots) {
    for (let index = 0; index < count; index++) {
      // A charge riding a replaced piece goes with it, and the delivery is never charged itself.
      const loaded: QueuedPiece = { type: 'O', power: null };
      if (index < pilot.queue.length) pilot.queue[index] = loaded;
      else pilot.queue.push(loaded);
    }
  }

  return draft;
}

/**
 * Switching soft drop on or off changes how long a cell takes, so the progress banked
 * toward the next one has to be rescaled with it. Carried over raw, a second of waiting at
 * level one becomes nineteen cells the instant the interval drops from sixty ticks to three.
 */
function retimeGravity(draft: BoardState, pilot: PilotState, softDropping: boolean): void {
  const before = cellTicks(draft, pilot, pilot.softDropping);
  const after = cellTicks(draft, pilot, softDropping);
  pilot.softDropping = softDropping;

  if (before <= 0) return;
  pilot.gravityAccum = Math.min((pilot.gravityAccum * after) / before, after);
}

function applyGravity(draft: BoardState, events: GameEvent[], pilot: PilotState): void {
  const active = pilot.active;
  if (!active) return;

  const ticksPerCell = cellTicks(draft, pilot, pilot.softDropping);

  pilot.gravityAccum += 1;
  let dropped = 0;
  while (pilot.gravityAccum >= ticksPerCell) {
    pilot.gravityAccum -= ticksPerCell;
    if (!tryMove(draft, pilot, 0, 1)) {
      pilot.gravityAccum = 0;
      break;
    }
    dropped++;
    pilot.rotatedLast = false;
  }

  if (dropped > 0) {
    pilot.grounded = false;
    if (pilot.softDropping) {
      draft.stats.score += dropped * SOFT_DROP_POINTS_PER_CELL;
      pilot.stats.score += dropped * SOFT_DROP_POINTS_PER_CELL;
      events.push({ kind: 'softDrop', playerId: pilot.playerId, cells: dropped });
    }
  }

  pilot.grounded = collides(
    draft.grid, active.type, active.rotation, active.x, active.y + 1, active.projectedOrientation,
  );
  // Only a new lowest row restarts the clock; kicks and slides on one level cannot.
  const bottom = bottomRow(active);
  if (bottom > pilot.lowestRow) {
    pilot.lowestRow = bottom;
    pilot.lockTimer = 0;
  }
  // An airborne piece still falls normally and only locks on its next contact.
  if (pilot.grounded || pilot.lockTimer > 0) {
    pilot.lockTimer = Math.min(pilot.lockTimer + 1, LOCK_DELAY_TICKS);
  }
  if (pilot.grounded && pilot.lockTimer >= LOCK_DELAY_TICKS) {
    lockPiece(draft, events, pilot);
  }
}

function checkGoals(draft: BoardState, events: GameEvent[]): void {
  if (draft.status !== 'playing') return;

  const reason = draft.mode.checkCompletion(draft.stats);
  if (reason) endGame(draft, events, reason);
}

/**
 * Announces passing a share of the goal, so a racer knows where they stand without
 * reading the HUD. Which shares those are is the mode's business, not the reducer's.
 */
function checkMilestones(draft: BoardState, events: GameEvent[], before: Stats): void {
  if (draft.status !== 'playing') return;

  const milestone = draft.mode.milestoneCrossed(before, draft.stats);
  if (!milestone) return;

  events.push({
    kind: 'milestone',
    playerId: null,
    milestone,
    progress: draft.mode.progress(draft.stats),
  });
}

function updateGhosts(draft: BoardState): void {
  for (const pilot of draft.pilots) {
    const active = pilot.active;
    pilot.ghostY = active
      ? active.y + dropDistance(
        draft.grid, active.type, active.rotation, active.x, active.y, active.projectedOrientation,
      )
      : 0;
  }
}

/**
 * Charges a board-wide amount against pilot contributions so a shared well's total stays
 * exactly their sum. Each contribution clamps at zero, so the board only loses what it can pay.
 */
function chargeArchitectPenalty(draft: BoardState, penalty: number): void {
  if (draft.pilots.length === 0) return;
  const share = Math.floor(penalty / draft.pilots.length);
  let remainder = penalty - share * draft.pilots.length;
  let charged = 0;
  for (const pilot of draft.pilots) {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    const due = Math.min(share + extra, pilot.stats.score);
    pilot.stats.score -= due;
    charged += due;
  }
  draft.stats.score -= charged;
}

/**
 * Retires a blueprint whose window elapsed without completion. Runs every tick because a pilot
 * who stops locking would otherwise hold one objective forever.
 */
function advanceArchitectExpiry(draft: BoardState, events: GameEvent[]): void {
  if (draft.status !== 'playing' || !draft.architect) return;
  if (!architectExpired(draft.architect, draft.stats.elapsedTicks)) return;
  const blueprint = draft.architect.current;
  const expiry = expireArchitect(draft.architect, draft.stats.elapsedTicks);
  draft.architect = expiry.state;
  chargeArchitectPenalty(draft, expiry.penalty);
  events.push({ kind: 'blueprintExpired', playerId: null, blueprint, penalty: expiry.penalty });
}

/**
 * Advances the board exactly one tick. Pure: identical (state, inputs) always yields
 * an identical result, which is what makes replays and lockstep netcode possible.
 */
export function tickBoard(
  state: BoardState,
  inputs: readonly PilotInput[] = [],
): BoardTickResult {
  if (state.status !== 'playing') return { state, events: [] };

  const events: GameEvent[] = [];
  const before = state.stats;
  const draft = draftOf(state);
  draft.tick++;
  draft.stats.elapsedTicks++;

  if (draft.clearDelay > 0) {
    draft.clearDelay--;
    if (draft.clearDelay === 0) resolveClear(draft, events);
    checkMilestones(draft, events, before);
    checkGoals(draft, events);
    advanceCosmic(draft, events);
    advanceArchitectExpiry(draft, events);
    updateGhosts(draft);
    return { state: draft, events };
  }

  for (const pilot of draft.pilots) {
    if (!pilot.active && draft.status === 'playing') {
      if (!draft.garbageOnLock) applyPendingGarbage(draft, events);
      if (draft.status === 'playing') spawn(draft, events, pilot);
    }
  }

  const budgets = new Map<PlayerId, TickInputBudget>();
  for (const input of inputs) {
    const pilot = draft.pilots.find((candidate) => candidate.playerId === input.playerId);
    if (!pilot) continue;
    const budget = budgets.get(input.playerId) ?? new TickInputBudget();
    budgets.set(input.playerId, budget);
    for (const action of input.actions) {
      if (budget.accept(action)) applyInput(draft, events, pilot, action);
    }
  }

  if (draft.status === 'playing' && draft.clearDelay === 0) {
    for (const pilot of draft.pilots) applyGravity(draft, events, pilot);
  }

  checkMilestones(draft, events, before);
  checkGoals(draft, events);
  advanceCosmic(draft, events);
  advanceArchitectExpiry(draft, events);
  updateGhosts(draft);
  return { state: draft, events };
}
