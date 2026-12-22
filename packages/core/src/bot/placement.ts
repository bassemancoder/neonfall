import type { InputAction } from '../engine/actions';
import { adaptiveSpawnPosition, collides, dropDistance, type Grid } from '../engine/board';
import { pieceCells, type Cell, type PieceType, type Rotation } from '../engine/pieces';
import {
  PROJECTED_SPAWN_ORIENTATION, projectedFootprint, projectedPlanarRotation, rotateProjectedOrientation,
} from '../engine/projected3d';
import {
  PROJECTED_TURNS, projectedTurnState, turnProjectedPiece, type ProjectedTurn,
} from '../engine/projectedTurn';
import { detectTSpin, type TSpin } from '../engine/scoring';
import { applyKick, kicksFor, rotationOrigin, targetRotation, type RotationDirection } from '../engine/srs';
import { LOCK_DELAY_TICKS } from '../engine/timing';
import type { RotationMode } from '../engine/types';

export interface Pose {
  rotation: Rotation;
  x: number;
  y: number;
  /** Projected-3D orientation; absent for 2D play and for steps along a flat path. */
  orientation?: number;
}

/** A place a piece can actually be steered to, and how it got there. */
export interface Placement {
  type: PieceType;
  rotation: Rotation;
  /** Projected-3D orientation at landing, present only when the search could Tilt. */
  orientation?: number;
  x: number;
  /** Row the piece comes to rest on after a hard drop. */
  y: number;
  /** True when the piece has to come out of the hold slot first. */
  fromHold: boolean;
  path?: readonly PlacementStep[];
}

export interface PlacementStep {
  action: Extract<InputAction, 'moveLeft' | 'moveRight' | 'moveDown' | 'rotateCw' | 'rotateCcw' | 'rotateFlip'>;
  from: Pose;
  to: Pose;
}

const SPINS: readonly (RotationDirection | null)[] = [null, 'cw', 'ccw', 'flip'];
const ROTATION_ACTIONS = [
  ['cw', 'rotateCw'], ['ccw', 'rotateCcw'], ['flip', 'rotateFlip'],
] as const;

/** Mirrors the reducer's rotate(): the first kick that fits wins, or the turn is refused. */
export function poseAfterSpin(
  grid: Grid,
  type: PieceType,
  pose: Pose,
  spin: RotationDirection | null,
  rotationMode: RotationMode = 'srs',
): Pose | null {
  if (spin === null) return pose;

  const to = targetRotation(pose.rotation, spin);
  const origin = rotationOrigin({ type, ...pose }, to, rotationMode);
  for (const kick of kicksFor(type, pose.rotation, to)) {
    const kicked = applyKick(origin.x, origin.y, kick);
    if (!collides(grid, type, to, kicked.x, kicked.y)) {
      return { rotation: to, x: kicked.x, y: kicked.y };
    }
  }
  return null;
}

export function spawnPose(
  type: PieceType,
  grid: Grid,
  lane: number,
  laneCount: number,
  projected = false,
): Pose {
  const { x, y } = adaptiveSpawnPosition(grid, type, lane, laneCount);
  return projected ? { rotation: 0, x, y, orientation: PROJECTED_SPAWN_ORIENTATION } : { rotation: 0, x, y };
}

function hits(grid: Grid, type: PieceType, pose: Pose, x = pose.x, y = pose.y): boolean {
  return collides(grid, type, pose.rotation, x, y, pose.orientation);
}

/** The cells a placement fills relative to its origin. */
export function placementCells(
  placement: Pick<Placement, 'type' | 'rotation' | 'orientation'>,
): readonly Cell[] {
  return placement.orientation === undefined
    ? pieceCells(placement.type, placement.rotation)
    : projectedFootprint(placement.type, placement.orientation, placement.rotation);
}

function straightDropFits(
  grid: Grid,
  type: PieceType,
  from: Pose,
  turns: readonly Pose[],
  x: number,
  interval: number,
  elapsed: number,
): boolean {
  let clock = elapsed || (hits(grid, type, from, from.x, from.y + 1) ? 1 : 0);
  let pose = from;
  let pressed = false;
  const step = (next: Pose): boolean => {
    if (clock > 0 && pressed) clock += interval;
    if (clock >= LOCK_DELAY_TICKS) return false;
    pose = next;
    if (clock === 0 && hits(grid, type, pose, pose.x, pose.y + 1)) clock = 1;
    pressed = true;
    return true;
  };
  for (const turned of turns) if (!step(turned)) return false;
  while (pose.x !== x) {
    if (!step({ ...pose, x: pose.x + Math.sign(x - pose.x) })) return false;
  }
  return !pressed || clock === 0 || clock + interval < LOCK_DELAY_TICKS;
}

/**
 * Straight-drop placements stay first. Skilled search also explores legal paths beneath
 * overhangs, keeping an input route for each additional landing.
 */
export function reachablePlacements(
  grid: Grid,
  type: PieceType,
  from: Pose,
  fromHold = false,
  skilled = false,
  moveIntervalTicks = 1,
  elapsedLockTicks = 0,
  rotationMode: RotationMode = 'srs',
  spinLandings = false,
  tilt = false,
): Placement[] {
  if (tilt && from.orientation !== undefined) {
    return projectedPlacements(grid, type, from, fromHold, skilled, moveIntervalTicks, elapsedLockTicks, rotationMode, spinLandings);
  }
  if (skilled && collides(grid, type, from.rotation, from.x, from.y)) return [];
  // Every turn of an O lands the same four cells, so three of them are wasted work.
  const spins = type === 'O' ? [null] : SPINS;
  const seen = new Set<number>();
  const found: Placement[] = [];

  for (const spin of spins) {
    const pose = poseAfterSpin(grid, type, from, spin, rotationMode);
    if (!pose) continue;

    const columns = [pose.x];
    // Out of bounds counts as blocked, so each walk terminates at the wall.
    for (let x = pose.x - 1; !collides(grid, type, pose.rotation, x, pose.y); x--) columns.push(x);
    for (let x = pose.x + 1; !collides(grid, type, pose.rotation, x, pose.y); x++) columns.push(x);

    for (const x of columns) {
      if (!straightDropFits(grid, type, from, spin === null ? [] : [pose], x, moveIntervalTicks, elapsedLockTicks)) continue;
      const key = pose.rotation * 1024 + (x + 32);
      if (seen.has(key)) continue;
      seen.add(key);

      const y = pose.y + dropDistance(grid, type, pose.rotation, x, pose.y);
      found.push({ type, rotation: pose.rotation, x, y, fromHold });
    }
  }
  return skilled ? tuckedPlacements(grid, type, from, fromHold, found, moveIntervalTicks, elapsedLockTicks, rotationMode, spinLandings) : found;
}

function spinAt(grid: Grid, from: Pose, to: Pose, rotationMode: RotationMode): TSpin {
  const origin = rotationOrigin({ type: 'T', ...from }, to.rotation, rotationMode);
  const kickIndex = kicksFor('T', from.rotation, to.rotation).findIndex((kick) => {
    const kicked = applyKick(origin.x, origin.y, kick);
    return kicked.x === to.x && kicked.y === to.y;
  });
  return detectTSpin(grid, to.rotation, to.x, to.y, true, kickIndex);
}

/** A positive hard-drop distance or a translation after rotation invalidates the spin. */
export function placementTSpin(grid: Grid, placement: Placement, rotationMode: RotationMode = 'srs'): TSpin {
  const last = placement.path?.at(-1);
  if (placement.type !== 'T' || !last || !last.action.startsWith('rotate') ||
    last.to.x !== placement.x || last.to.y !== placement.y || last.to.rotation !== placement.rotation) return 'none';
  return spinAt(grid, last.from, last.to, rotationMode);
}

function tuckedPlacements(
  grid: Grid,
  type: PieceType,
  from: Pose,
  fromHold: boolean,
  found: Placement[],
  moveIntervalTicks: number,
  elapsedLockTicks: number,
  rotationMode: RotationMode,
  spinLandings: boolean,
): Placement[] {
  const { width, height } = grid.dimensions;
  let surface = height;
  let overhang = false;
  for (let column = 0; column < width; column++) {
    let covered = false;
    for (let row = 0; row < height; row++) {
      if (grid.cells[row * width + column] !== 0) {
        covered = true;
        surface = Math.min(surface, row);
      } else if (covered) overhang = true;
    }
  }
  if (!overhang) return found;

  const stride = width + 8;
  const keyOf = (pose: Pose) => (pose.rotation * (height + 8) + pose.y + 4) * stride + pose.x + 4;
  const seen = new Uint8Array(4 * (height + 8) * stride).fill(LOCK_DELAY_TICKS);
  const landings = new Set(found.map(keyOf));
  const spinRoutes = spinLandings && type === 'T' ? new Map<string, Placement>() : null;
  const nodes: { pose: Pose; parent: number; action: PlacementStep['action']; lockTicks: number }[] = [];
  const pathTo = (index: number): PlacementStep[] => {
    const path: PlacementStep[] = [];
    for (let cursor = index; nodes[cursor].parent >= 0; cursor = nodes[cursor].parent) {
      const node = nodes[cursor];
      path.push({ action: node.action, from: nodes[node.parent].pose, to: node.pose });
    }
    return path.reverse();
  };
  const offer = (pose: Pose, parent: number, action: PlacementStep['action']) => {
    if (pose.x < -4 || pose.x >= width || pose.y < -4 || pose.y >= height) return;
    const key = keyOf(pose);
    if (collides(grid, type, pose.rotation, pose.x, pose.y)) return;
    const prior = parent >= 0 ? nodes[parent].lockTicks : elapsedLockTicks;
    const presses = parent >= 0 && action === 'moveDown' ? pose.y - nodes[parent].pose.y : 1;
    // The first key is available now. Later keys must wait even if a kick left the floor.
    const delay = parent >= 0 ? (presses - (nodes[parent].parent < 0 ? 1 : 0)) * moveIntervalTicks : 0;
    const lockTicks = prior > 0 ? prior + delay
      : collides(grid, type, pose.rotation, pose.x, pose.y + 1) ? 1 : 0;
    // Keep a spin-ending route even when an earlier translation reached these same
    // cells. This adds landings, not graph nodes or extra preview/search depth.
    if (spinRoutes && parent >= 0 && action.startsWith('rotate') &&
      lockTicks + moveIntervalTicks < LOCK_DELAY_TICKS &&
      collides(grid, type, pose.rotation, pose.x, pose.y + 1)) {
      const spin = spinAt(grid, nodes[parent].pose, pose, rotationMode);
      const spinKey = `${key}:${spin}`;
      if (spin !== 'none' && !spinRoutes.has(spinKey)) {
        spinRoutes.set(spinKey, {
          type, ...pose, fromHold,
          path: [...pathTo(parent), { action, from: nodes[parent].pose, to: pose }],
        });
      }
    }
    if (lockTicks >= seen[key]) return;
    seen[key] = lockTicks;
    nodes.push({ pose, parent, action, lockTicks });
  };
  offer(from, -1, 'moveDown');

  for (let index = 0; index < nodes.length; index++) {
    const { pose, lockTicks } = nodes[index];
    const down = { ...pose, y: Math.max(pose.y + 1, surface - 4) };
    if (collides(grid, type, pose.rotation, pose.x, pose.y + 1)) {
      // Include the finishing hard drop, rather than relying on an accidental auto-lock.
      if (lockTicks + moveIntervalTicks < LOCK_DELAY_TICKS && !landings.has(keyOf(pose))) {
        found.push({ type, ...pose, fromHold, path: pathTo(index) });
        landings.add(keyOf(pose));
      }
    } else offer(down, index, 'moveDown');

    offer({ ...pose, x: pose.x - 1 }, index, 'moveLeft');
    offer({ ...pose, x: pose.x + 1 }, index, 'moveRight');
    if (type !== 'O') {
      for (const [spin, action] of ROTATION_ACTIONS) {
        const rotated = poseAfterSpin(grid, type, pose, spin, rotationMode);
        if (rotated) offer(rotated, index, action);
      }
    }
  }
  if (spinRoutes) {
    for (const placement of found) spinRoutes.delete(`${keyOf(placement)}:${placementTSpin(grid, placement, rotationMode)}`);
    // At most two other spin classes per existing landing, without widening the graph.
    for (const placement of spinRoutes.values()) if (landings.has(keyOf(placement))) found.push(placement);
  }
  return found;
}

interface ProjectedRoute {
  pose: Pose & { orientation: number };
  /** The pose after each press, for the lock clock. */
  presses: Pose[];
  first: ProjectedTurn | null;
}

const shapeKeys = new Map<PieceType, string[]>();

function shapeKey(type: PieceType, orientation: number, rotation: Rotation): string {
  let cache = shapeKeys.get(type);
  if (!cache) shapeKeys.set(type, cache = []);
  const index = orientation * 4 + rotation;
  let key = cache[index];
  if (key === undefined) {
    const cells = projectedFootprint(type, orientation, rotation);
    const minX = Math.min(...cells.map((cell) => cell.x));
    const minY = Math.min(...cells.map((cell) => cell.y));
    key = cells.map((cell) => `${cell.x - minX},${cell.y - minY}`).sort().join('|');
    cache[index] = key;
  }
  return key;
}

const shapeCounts = new Map<PieceType, number[]>();

/** Footprints turning can reach from a facing in open space; a stack can only remove some. */
function reachableShapeCount(type: PieceType, orientation: number, rotation: Rotation): number {
  let cache = shapeCounts.get(type);
  if (!cache) shapeCounts.set(type, cache = []);
  const start = orientation * 4 + rotation;
  const cached = cache[start];
  if (cached !== undefined) return cached;
  const states: [number, Rotation][] = [[orientation, rotation]];
  const seen = new Set([start]);
  const shapes = new Set<string>();
  for (let index = 0; index < states.length; index++) {
    const [current, facing] = states[index] as [number, Rotation];
    shapes.add(shapeKey(type, current, facing));
    for (const turn of PROJECTED_TURNS) {
      const next = projectedTurnState(type, current, facing, turn);
      const key = next.projectedOrientation * 4 + next.rotation;
      if (seen.has(key)) continue;
      seen.add(key);
      states.push([next.projectedOrientation, next.rotation]);
    }
  }
  cache[start] = shapes.size;
  return shapes.size;
}

/**
 * Visits every facing reachable by turning in place, each by its shortest press sequence, until
 * `visit` returns true. Steering runs the same search from wherever the piece is, so both agree
 * on which route reaches a facing.
 */
function projectedRoutes(
  grid: Grid,
  type: PieceType,
  from: Pose & { orientation: number },
  rotationMode: RotationMode,
  visit: (route: ProjectedRoute) => boolean,
): void {
  const routes: ProjectedRoute[] = [{ pose: from, presses: [], first: null }];
  if (visit(routes[0] as ProjectedRoute)) return;
  const seen = new Set([from.orientation * 4 + from.rotation]);
  for (let index = 0; index < routes.length; index++) {
    const { pose, presses, first } = routes[index] as ProjectedRoute;
    for (const turn of PROJECTED_TURNS) {
      const next = turnProjectedPiece(grid, { type, ...pose, projectedOrientation: pose.orientation }, turn, rotationMode);
      if (!next) continue;
      const key = next.projectedOrientation * 4 + next.rotation;
      if (seen.has(key)) continue;
      seen.add(key);
      const turned = { rotation: next.rotation, x: next.x, y: next.y, orientation: next.projectedOrientation };
      const route = { pose: turned, presses: [...presses, turned], first: first ?? turn };
      if (visit(route)) return;
      routes.push(route);
    }
  }
}

/** In-plane turns keep the piece flat, so the orientation follows from the rotation alone. */
function inPlaneOrientation(orientation: number, fromRotation: Rotation, toRotation: Rotation): number {
  let turned = orientation;
  for (let step = (toRotation - fromRotation + 4) % 4; step > 0; step--) turned = rotateProjectedOrientation(turned, 'cw');
  return turned;
}

function projectedPlacements(
  grid: Grid,
  type: PieceType,
  from: Pose,
  fromHold: boolean,
  skilled: boolean,
  moveIntervalTicks: number,
  elapsedLockTicks: number,
  rotationMode: RotationMode,
  spinLandings: boolean,
): Placement[] {
  const orientation = from.orientation as number;
  if (skilled && hits(grid, type, from)) return [];
  const { width } = grid.dimensions;
  const shapes = new Set<string>();
  const landings = new Set<string>();
  const found: Placement[] = [];
  const allShapes = reachableShapeCount(type, orientation, from.rotation);

  projectedRoutes(grid, type, { ...from, orientation }, rotationMode, ({ pose, presses }) => {
    // Many facings project to the same footprint; the first route to it is the shortest.
    const shape = shapeKey(type, pose.orientation, pose.rotation);
    if (shapes.has(shape)) return false;
    shapes.add(shape);

    const columns = [pose.x];
    for (let x = pose.x - 1; !hits(grid, type, pose, x); x--) columns.push(x);
    for (let x = pose.x + 1; !hits(grid, type, pose, x); x++) columns.push(x);

    for (const x of columns) {
      if (!straightDropFits(grid, type, from, presses, x, moveIntervalTicks, elapsedLockTicks)) continue;
      const y = pose.y + dropDistance(grid, type, pose.rotation, x, pose.y, pose.orientation);
      const cells = placementCells({ type, rotation: pose.rotation, orientation: pose.orientation })
        .map((cell) => (y + cell.y) * width + x + cell.x)
        .sort((a, b) => a - b)
        .join(',');
      if (landings.has(cells)) continue;
      landings.add(cells);
      found.push({ type, rotation: pose.rotation, orientation: pose.orientation, x, y, fromHold });
    }
    return shapes.size >= allShapes;
  });

  // Slides beneath overhangs stay flat, so they only start from an ordinary flat facing.
  if (!skilled || projectedPlanarRotation(type, orientation) === null) return found;
  const flatFrom: Pose = { rotation: from.rotation, x: from.x, y: from.y };
  const flat: Placement[] = [];
  for (const placement of found) {
    if (placement.orientation !== inPlaneOrientation(orientation, from.rotation, placement.rotation)) continue;
    flat.push({ type, rotation: placement.rotation, x: placement.x, y: placement.y, fromHold });
  }
  const known = flat.length;
  const tucked = tuckedPlacements(
    grid, type, flatFrom, fromHold, flat, moveIntervalTicks, elapsedLockTicks, rotationMode, spinLandings,
  );
  for (const placement of tucked.slice(known)) {
    found.push({ ...placement, orientation: inPlaneOrientation(orientation, from.rotation, placement.rotation) });
  }
  return found;
}

/**
 * The next press toward a projected facing: the first turn of the search's own route when one
 * exists from here, otherwise the shortest route ignoring the stack, to try kicks after a move.
 */
export function projectedTurnToward(
  grid: Grid,
  type: PieceType,
  from: Pose & { orientation: number },
  to: { orientation: number; rotation: Rotation },
  rotationMode: RotationMode = 'srs',
): ProjectedTurn | null {
  if (from.orientation === to.orientation && from.rotation === to.rotation) return null;
  const route: { first: ProjectedTurn | null } = { first: null };
  projectedRoutes(grid, type, from, rotationMode, ({ pose, first }) => {
    if (pose.orientation !== to.orientation || pose.rotation !== to.rotation) return false;
    route.first = first;
    return true;
  });
  if (route.first) return route.first;

  const states: { orientation: number; rotation: Rotation; first: ProjectedTurn | null }[] = [
    { orientation: from.orientation, rotation: from.rotation, first: null },
  ];
  const seen = new Set([from.orientation * 4 + from.rotation]);
  for (let index = 0; index < states.length; index++) {
    const state = states[index] as (typeof states)[number];
    for (const turn of PROJECTED_TURNS) {
      const next = projectedTurnState(type, state.orientation, state.rotation, turn);
      const first = state.first ?? turn;
      if (next.projectedOrientation === to.orientation && next.rotation === to.rotation) return first;
      const key = next.projectedOrientation * 4 + next.rotation;
      if (seen.has(key)) continue;
      seen.add(key);
      states.push({ orientation: next.projectedOrientation, rotation: next.rotation, first });
    }
  }
  return null;
}

/** Shortest turn from one facing to another, matching what a single keypress can do. */
export function spinToward(from: Rotation, to: Rotation): RotationDirection | null {
  if (from === to) return null;
  if (targetRotation(from, 'cw') === to) return 'cw';
  if (targetRotation(from, 'ccw') === to) return 'ccw';
  return 'flip';
}
