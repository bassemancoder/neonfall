import type { InputAction } from '../engine/actions';
import { BLUEPRINT_IDS } from '../engine/architect';
import { absoluteCells, collides, dropDistance, type Grid } from '../engine/board';
import { isProjectedOrientation } from '../engine/projected3d';
import type { ProjectedTurn } from '../engine/projectedTurn';
import { rotationOrigin } from '../engine/srs';
import { LOCK_DELAY_TICKS } from '../engine/timing';
import type { BoardSnapshotView } from '../game/BoardSimulation';
import {
  poseAfterSpin, projectedTurnToward, spinToward, type Placement, type PlacementStep, type Pose,
} from './placement';
import { botProfile, type BotProfile } from './profiles';
import { choosePlacement, overlapWith } from './search';
import type { BotWeights } from './evaluate';
import { DEFAULT_BOT_KIND, type Bot, type BotContext, type BotView } from './types';

/** Presses that changed nothing before the bot settles for where the piece already is. */
const STALL_PRESSES = 6;

/** How long a bot will hold its drop to let another pilot land in the spot first. */
const YIELD_TICKS = 90;

/** The snapshot already carries a grid's worth of cells and its dimensions. */
export function gridOf(board: BoardSnapshotView): Grid {
  return { dimensions: board.dimensions, cells: board.cells };
}

/**
 * Cells another pilot is about to drop into. Coop pieces pass through each other in
 * flight and only fold together on lock, so this is a warning, not a wall.
 */
export function ghostCells(view: BotView): ReadonlySet<number> {
  const cells = new Set<number>();
  const { width } = view.board.dimensions;

  for (const pilot of view.board.pilots) {
    if (pilot.playerId === view.pilot.playerId || !pilot.active) continue;
    for (const cell of absoluteCells(
      pilot.active.type,
      pilot.active.rotation,
      pilot.active.x,
      pilot.ghostY,
      pilot.active.projectedOrientation,
    )) {
      cells.add(cell.y * width + cell.x);
    }
  }
  return cells;
}

/** Projected-3D play lets every tier above Easy turn through depth. */
export function botTilts(difficulty: BotContext['difficulty'], projectedOrientation: number | undefined): boolean {
  return projectedOrientation !== undefined && difficulty !== 'easy';
}

/** Whether a planned landing is still open at the piece's height once it faces the right way. */
export function laneBlocked(
  grid: Grid,
  active: NonNullable<BotView['pilot']['active']>,
  target: Placement,
  rotationMode: BotContext['rotationMode'],
): boolean {
  if (target.orientation === undefined) {
    return collides(grid, active.type, target.rotation, target.x,
      rotationOrigin(active, target.rotation, rotationMode).y, active.projectedOrientation);
  }
  // Turning through depth moves the piece; until it faces the target, the route decides.
  return active.projectedOrientation === target.orientation && active.rotation === target.rotation &&
    collides(grid, active.type, target.rotation, target.x, active.y, target.orientation);
}

const TURN_ACTIONS: Record<ProjectedTurn, InputAction> = {
  cw: 'rotateCw', ccw: 'rotateCcw', flip: 'rotateFlip', tilt: 'tilt',
};

export function activePoseOf(active: NonNullable<BotView['pilot']['active']>, tilt: boolean): Pose {
  return tilt && active.projectedOrientation !== undefined
    ? { rotation: active.rotation, x: active.x, y: active.y, orientation: active.projectedOrientation }
    : { rotation: active.rotation, x: active.x, y: active.y };
}

/**
 * Picks a landing spot for each new piece, then steers towards it one keypress at a time,
 * checking the result of every press against the next frame. Steering closed-loop rather
 * than replaying a script is what lets it cope with gravity, garbage arriving, the stack
 * sliding under Drift, and having its controls reversed without being told about any of it.
 */
export class HeuristicBot implements Bot {
  readonly kind = DEFAULT_BOT_KIND;

  private readonly context: BotContext;
  private profile: BotProfile | null = null;
  private target: Placement | null = null;
  private pathIndex = 0;
  private plannedCells: Uint8Array | null = null;
  private plannedArchitect: { current: string; progress: number; completed: number } | null = null;
  private generation = -1;
  private waited = 0;
  private cooldown = 0;
  private holdUsed = false;
  /** Set once the bot notices a press moving the piece the wrong way. */
  private mirrored = false;
  private expecting: { x: number; dx: number } | null = null;
  private sinceProgress = 0;
  private lastPose = '';
  private elapsedLockTicks = 0;

  constructor(context: BotContext) {
    this.context = context;
  }

  checkpoint(): HeuristicBotCheckpoint {
    return structuredClone({
      version: 1 as const,
      kind: this.kind,
      rngSeed: this.context.rng.seed,
      profile: this.profile,
      target: this.target,
      pathIndex: this.pathIndex,
      plannedCells: this.plannedCells ? Array.from(this.plannedCells) : null,
      plannedArchitect: this.plannedArchitect,
      generation: this.generation,
      waited: this.waited,
      cooldown: this.cooldown,
      holdUsed: this.holdUsed,
      mirrored: this.mirrored,
      expecting: this.expecting,
      sinceProgress: this.sinceProgress,
      lastPose: this.lastPose,
      elapsedLockTicks: this.elapsedLockTicks,
    });
  }

  restoreCheckpoint(value: unknown): void {
    if (isRecord(value) && isRecord(value.profile) && isRecord(value.profile.weights) &&
      !Object.hasOwn(value.profile.weights, 'blocksAboveHoles')) {
      value = {
        ...value,
        profile: { ...value.profile, weights: { ...value.profile.weights, blocksAboveHoles: 0 } },
      };
    }
    if (!isHeuristicBotCheckpoint(value) ||
      (value.target?.path !== undefined && value.pathIndex > value.target.path.length)) {
      throw new Error('Invalid heuristic bot checkpoint');
    }
    this.context.rng.seed = value.rngSeed;
    this.profile = value.profile ? structuredClone(value.profile) : null;
    this.target = value.target ? structuredClone(value.target) : null;
    this.pathIndex = value.pathIndex;
    this.plannedCells = value.plannedCells ? Uint8Array.from(value.plannedCells) : null;
    this.plannedArchitect = value.plannedArchitect ? structuredClone(value.plannedArchitect) : null;
    this.generation = value.generation;
    this.waited = value.waited;
    this.cooldown = value.cooldown;
    this.holdUsed = value.holdUsed;
    this.mirrored = value.mirrored;
    this.expecting = value.expecting ? structuredClone(value.expecting) : null;
    this.sinceProgress = value.sinceProgress;
    this.lastPose = value.lastPose;
    this.elapsedLockTicks = value.elapsedLockTicks;
  }

  observe(view: BotView): readonly InputAction[] {
    const profile = this.profileFor(view);
    const pilot = view.pilot;
    const active = pilot.active;

    if (view.board.status !== 'playing' || !active) {
      this.target = null;
      return [];
    }
    // Input is discarded while rows are clearing, so a press here would just be lost.
    if (view.board.clearDelay > 0) return [];

    this.learnDirection(active.x);

    if (pilot.stats.piecesPlaced !== this.generation) {
      this.generation = pilot.stats.piecesPlaced;
      this.restart();
    }
    // Contact is visible in the grid; replanning and airborne kicks do not renew its clock.
    if (this.elapsedLockTicks > 0) this.elapsedLockTicks = Math.min(LOCK_DELAY_TICKS, this.elapsedLockTicks + 1);
    else if (collides(
      gridOf(view.board), active.type, active.rotation, active.x, active.y + 1, active.projectedOrientation,
    )) {
      this.elapsedLockTicks = 1;
    }
    if (this.target && this.target.type !== active.type) this.target = null;

    if (!this.target) {
      if (this.waited < profile.reactionTicks) {
        this.waited++;
        return [];
      }
      this.aim(view, ghostCells(view));
      if (!this.target) return [];
    }

    if (this.cooldown > 0) {
      this.cooldown--;
      return [];
    }
    // The stack rises and slides while a piece is still falling, the piece itself drops past
    // columns it could reach a moment ago, and another pilot can steer their ghost onto the
    // spot we were aiming for. Re-aim on the spot rather than spending the frame doing
    // nothing, or gravity lands the piece before a plan ever survives long enough.
    const ghosts = ghostCells(view);
    const width = view.board.dimensions.width;
    const taken = profile.avoidGhosts && overlapWith(this.target, width, ghosts) > 0;
    const stackChanged = this.plannedCells !== null && (
      this.plannedCells.length !== view.board.cells.length ||
      this.plannedCells.some((cell, index) => (cell !== 0) !== (view.board.cells[index] !== 0))
    );
    const goal = view.board.architect;
    const goalChanged = this.plannedArchitect !== null && goal !== undefined && (
      goal.current !== this.plannedArchitect.current || goal.progress !== this.plannedArchitect.progress ||
      goal.completed !== this.plannedArchitect.completed
    );

    if (
      stackChanged ||
      goalChanged ||
      taken ||
      (this.target.path
        ? this.pathAction(view) === null
        : laneBlocked(gridOf(view.board), active, this.target, this.context.rotationMode))
    ) {
      this.aim(view, ghosts);
      // A remote plan can be briefly unusable while a fresh one is on its way: wait, never drop in place.
      if (!this.target) return this.context.planner ? [] : this.commit();
    }

    return this.press(view, profile);
  }

  /** Picks a landing spot for the piece in play. */
  private aim(view: BotView, ghosts: ReadonlySet<number>): void {
    this.target = this.plan(view, ghosts);
    this.pathIndex = 0;
    const goal = view.board.architect;
    this.plannedArchitect = goal ? { current: goal.current, progress: goal.progress, completed: goal.completed } : null;
    if (view.gameMode === 'cosmic' || view.gameMode === 'architect' || view.board.pilots.length > 1 || this.target?.path) {
      if (this.plannedCells?.length !== view.board.cells.length) {
        this.plannedCells = new Uint8Array(view.board.cells.length);
      }
      this.plannedCells.set(view.board.cells);
    } else this.plannedCells = null;
  }

  private press(view: BotView, profile: BotProfile): readonly InputAction[] {
    const target = this.target as Placement;
    const active = view.pilot.active as NonNullable<typeof view.pilot.active>;
    this.cooldown = Math.max(0, profile.moveIntervalTicks - 1);

    // Progress is judged from one press to the next, never per frame: a slow bot spends most
    // of its frames waiting on the cooldown, and counting those as stuck had it give up and
    // drop on the spot after barely a press.
    const facing = active.projectedOrientation === undefined ? '' : `${active.projectedOrientation}/`;
    const pose = `${facing}${active.rotation}:${active.x}${target.path ? `:${active.y}` : ''}`;
    if (pose === this.lastPose) this.sinceProgress++;
    else this.sinceProgress = 0;
    this.lastPose = pose;

    if (this.sinceProgress > STALL_PRESSES) return this.commit();

    if (target.fromHold && !this.holdUsed) {
      if (view.pilot.holdLocked) {
        this.target = null;
        return [];
      }
      // The piece changes under us, so the next frame plans again for whatever arrives.
      this.holdUsed = true;
      this.elapsedLockTicks = 0;
      this.target = null;
      this.lastPose = '';
      return ['hold'];
    }

    if (target.path) {
      const action = this.pathAction(view);
      if (action === null) {
        this.target = null;
        return [];
      }
      if (action !== 'hardDrop') {
        if (action === 'moveLeft' || action === 'moveRight') {
          this.expecting = { x: active.x, dx: action === 'moveLeft' ? -1 : 1 };
          return [this.mirrored ? (action === 'moveLeft' ? 'moveRight' : 'moveLeft') : action];
        }
        return [action];
      }
    }

    if (target.orientation !== undefined && active.projectedOrientation !== undefined) {
      if (active.projectedOrientation !== target.orientation || active.rotation !== target.rotation) {
        const turn = projectedTurnToward(
          gridOf(view.board), active.type,
          { rotation: active.rotation, x: active.x, y: active.y, orientation: active.projectedOrientation },
          { orientation: target.orientation, rotation: target.rotation }, this.context.rotationMode,
        );
        if (turn === null) {
          this.target = null;
          return [];
        }
        return [TURN_ACTIONS[turn]];
      }
    } else if (active.rotation !== target.rotation) {
      const spin = spinToward(active.rotation, target.rotation);
      if (spin === 'cw') return ['rotateCw'];
      if (spin === 'ccw') return ['rotateCcw'];
      return ['rotateFlip'];
    }

    if (active.x !== target.x) {
      const wantsLeft = target.x < active.x;
      this.expecting = { x: active.x, dx: wantsLeft ? -1 : 1 };
      // Reverse is applied inside the engine, so the only way to know is to watch.
      return this.mirrored === wantsLeft ? ['moveRight'] : ['moveLeft'];
    }

    // Lined up, but somebody else is coming down into the same cells. Two pieces that
    // settle together get folded into one and leave a hole, so wait a beat and let them
    // land first. Gravity puts a floor under the wait, so this can never hold forever.
    if (this.yielding(view, target)) {
      this.waited++;
      return [];
    }

    return this.commit();
  }

  private pathAction(view: BotView): PlacementStep['action'] | 'hardDrop' | 'hold' | null {
    const target = this.target;
    const active = view.pilot.active;
    if (!target?.path || !active) return null;
    if (target.fromHold && !this.holdUsed) return 'hold';
    const same = (pose: Pose) => pose.rotation === active.rotation && pose.x === active.x && pose.y === active.y;
    while (this.pathIndex < target.path.length) {
      const step = target.path[this.pathIndex];
      if (same(step.to)) { this.pathIndex++; continue; }
      if (step.action === 'moveDown' && active.rotation === step.from.rotation && active.x === step.from.x &&
        active.y >= step.from.y && active.y < step.to.y) {
        return collides(
          gridOf(view.board), active.type, active.rotation, active.x, active.y + 1, active.projectedOrientation,
        ) ? null : 'moveDown';
      }
      if (!same(step.from)) return null;
      const grid = gridOf(view.board);
      if (step.action === 'moveLeft' || step.action === 'moveRight') {
        if (collides(
          grid, active.type, active.rotation, step.to.x, step.to.y, active.projectedOrientation,
        )) return null;
      } else {
        const spin = step.action === 'rotateCw' ? 'cw' : step.action === 'rotateCcw' ? 'ccw' : 'flip';
        const next = poseAfterSpin(grid, active.type, active, spin, this.context.rotationMode);
        if (!next || next.x !== step.to.x || next.y !== step.to.y || next.rotation !== step.to.rotation) return null;
      }
      return step.action;
    }
    return active.x === target.x && active.rotation === target.rotation &&
      active.y + dropDistance(
        gridOf(view.board), active.type, active.rotation, active.x, active.y, active.projectedOrientation,
      ) === target.y
      ? 'hardDrop' : null;
  }

  /** True while another pilot's piece is about to come to rest where this one is aimed. */
  private yielding(view: BotView, target: Placement): boolean {
    if (view.board.pilots.length < 2 || this.waited > YIELD_TICKS) return false;
    return overlapWith(target, view.board.dimensions.width, ghostCells(view)) > 0;
  }

  private commit(): readonly InputAction[] {
    this.target = null;
    this.sinceProgress = 0;
    return ['hardDrop'];
  }

  /** A press that moved the piece the wrong way means the controls are reversed. */
  private learnDirection(x: number): void {
    const expecting = this.expecting;
    if (!expecting) return;
    this.expecting = null;

    const moved = x - expecting.x;
    if (moved !== 0 && Math.sign(moved) !== Math.sign(expecting.dx)) this.mirrored = !this.mirrored;
  }

  private restart(): void {
    this.target = null;
    this.waited = 0;
    this.holdUsed = false;
    this.sinceProgress = 0;
    this.lastPose = '';
    this.expecting = null;
    this.elapsedLockTicks = 0;
  }

  private profileFor(view: BotView): BotProfile {
    this.profile ??= botProfile(this.context.difficulty, view.matchMode, view.gameMode);
    return this.profile;
  }

  private plan(view: BotView, ghosts: ReadonlySet<number>): Placement | null {
    const pilot = view.pilot;
    const active = pilot.active;
    if (!active) return null;
    if (this.context.planner) return this.context.planner(view);

    const preview = pilot.next.map((entry) => entry.type);
    const holdEmpty = pilot.hold === null;
    const holdCandidate = this.holdUsed ? null : (pilot.hold ?? preview[0] ?? null);
    const tilt = botTilts(this.context.difficulty, active.projectedOrientation);

    return choosePlacement({
      rotationMode: this.context.rotationMode ?? 'srs',
      ...(tilt ? { tilt } : {}),
      cells: view.board.cells,
      dimensions: view.board.dimensions,
      activeType: active.type,
      activePose: activePoseOf(active, tilt),
      elapsedLockTicks: this.elapsedLockTicks > 0 ? this.elapsedLockTicks + this.cooldown : 0,
      holdCandidate,
      holdEmpty,
      holdLocked: pilot.holdLocked,
      preview,
      lane: pilot.lane,
      laneCount: view.board.pilots.length,
      ghosts,
      profile: this.profileFor(view),
      ...(view.gameMode === 'architect' && view.board.architect ? { architect: view.board.architect } : {}),
    }, this.context.rng);
  }
}

export interface HeuristicBotCheckpoint {
  version: 1;
  kind: string;
  rngSeed: number;
  profile: BotProfile | null;
  target: Placement | null;
  pathIndex: number;
  plannedCells: number[] | null;
  plannedArchitect: { current: string; progress: number; completed: number } | null;
  generation: number;
  waited: number;
  cooldown: number;
  holdUsed: boolean;
  mirrored: boolean;
  expecting: { x: number; dx: number } | null;
  sinceProgress: number;
  lastPose: string;
  elapsedLockTicks: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function integerBetween(value: unknown, minimum: number, maximum: number): value is number {
  return Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}

function validPose(value: unknown): value is Pose {
  return isRecord(value) && integerBetween(value.rotation, 0, 3) &&
    hasExactKeys(value, { rotation: true, x: true, y: true }) &&
    integerBetween(value.x, -100, 100) && integerBetween(value.y, -100, 100);
}

function validPlacement(value: unknown, maxPath = 4096): value is Placement | null {
  if (value === null) return true;
  if (!isRecord(value) || !['I', 'O', 'T', 'S', 'Z', 'J', 'L'].includes(String(value.type)) ||
    !hasAllowedKeys(value, ['type', 'rotation', 'orientation', 'x', 'y', 'fromHold', 'path']) ||
    !integerBetween(value.rotation, 0, 3) || !integerBetween(value.x, -100, 100) ||
    (value.orientation !== undefined && !isProjectedOrientation(value.orientation)) ||
    !integerBetween(value.y, -100, 100) || typeof value.fromHold !== 'boolean') return false;
  if (value.path === undefined) return true;
  return Array.isArray(value.path) && value.path.length <= maxPath && value.path.every((step) =>
    isRecord(step) && ['moveLeft', 'moveRight', 'moveDown', 'rotateCw', 'rotateCcw', 'rotateFlip'].includes(String(step.action)) &&
    hasExactKeys(step, { action: true, from: true, to: true }) &&
    validPose(step.from) && validPose(step.to));
}

/** A placement as received from outside the process: shape and bounds only, never trusted for legality. */
export function isPlacement(value: unknown, maxPath: number): value is Placement {
  return value !== null && validPlacement(value, maxPath);
}

function validProfile(value: unknown): value is BotProfile | null {
  if (value === null) return true;
  if (!isRecord(value) || !hasExactKeys(value, {
    reactionTicks: true, moveIntervalTicks: true, lookahead: true, beamWidth: true,
    avoidGhosts: true, skilledMoves: true, weights: true,
  }) || !integerBetween(value.reactionTicks, 0, 1_000_000) ||
    !integerBetween(value.moveIntervalTicks, 1, 1_000_000) || !integerBetween(value.lookahead, 0, 8) ||
    !integerBetween(value.beamWidth, 1, 64) || typeof value.avoidGhosts !== 'boolean' ||
    typeof value.skilledMoves !== 'boolean' || !isRecord(value.weights)) return false;
  return hasExactKeys(value.weights, botWeightShape) &&
    Object.values(value.weights).every((weight) => typeof weight === 'number' && Number.isFinite(weight));
}

function validArchitectPlan(value: unknown): value is HeuristicBotCheckpoint['plannedArchitect'] {
  return value === null || (isRecord(value) && hasExactKeys(value, { current: true, progress: true, completed: true }) &&
    BLUEPRINT_IDS.includes(value.current as (typeof BLUEPRINT_IDS)[number]) &&
    integerBetween(value.progress, 0, 1_000_000) && integerBetween(value.completed, 0, 10_000_000));
}

function validExpectation(value: unknown): value is HeuristicBotCheckpoint['expecting'] {
  return value === null || (isRecord(value) && hasExactKeys(value, { x: true, dx: true }) &&
    integerBetween(value.x, -100, 100) &&
    (value.dx === -1 || value.dx === 1));
}

function isHeuristicBotCheckpoint(value: unknown): value is HeuristicBotCheckpoint {
  return isRecord(value) && hasExactKeys(value, {
    version: true, kind: true, rngSeed: true, profile: true, target: true, pathIndex: true,
    plannedCells: true, plannedArchitect: true, generation: true, waited: true, cooldown: true,
    holdUsed: true, mirrored: true, expecting: true, sinceProgress: true, lastPose: true,
    elapsedLockTicks: true,
  }) && value.version === 1 && value.kind === DEFAULT_BOT_KIND &&
    integerBetween(value.rngSeed, 0, 0xffffffff) && validProfile(value.profile) && validPlacement(value.target) &&
    integerBetween(value.pathIndex, 0, 4096) &&
    (value.plannedCells === null || (Array.isArray(value.plannedCells) && value.plannedCells.length <= 2000 &&
      value.plannedCells.every((cell) => integerBetween(cell, 0, 255)))) &&
    validArchitectPlan(value.plannedArchitect) && integerBetween(value.generation, -1, 10_000_000) &&
    integerBetween(value.waited, 0, 10_000_000) && integerBetween(value.cooldown, 0, 1_000_000) &&
    typeof value.holdUsed === 'boolean' && typeof value.mirrored === 'boolean' &&
    validExpectation(value.expecting) && integerBetween(value.sinceProgress, 0, 10_000_000) &&
    typeof value.lastPose === 'string' && value.lastPose.length <= 128 &&
    integerBetween(value.elapsedLockTicks, 0, LOCK_DELAY_TICKS);
}

const botWeightShape: BotWeights = {
  landingHeight: 0, rowsCleared: 0, rowTransitions: 0, columnTransitions: 0, holes: 0,
  blocksAboveHoles: 0, wellSums: 0, fourLineWell: 0, fourLineClear: 0, ceiling: 0, overlap: 0,
};

function hasExactKeys(value: unknown, shape: object): boolean {
  if (!isRecord(value)) return false;
  const expected = Object.keys(shape).sort();
  const actual = Object.keys(value).sort();
  return expected.length === actual.length && expected.every((key, index) => key === actual[index]);
}

function hasAllowedKeys(value: unknown, allowed: readonly string[]): boolean {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}
