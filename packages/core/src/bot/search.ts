import { collides } from '../engine/board';
import type { BoardDimensions } from '../engine/constants';
import { PIECES, type PieceType } from '../engine/pieces';
import { nextInt, type Rng } from '../engine/rng';
import type { RotationMode } from '../engine/types';
import { evaluateArchitectPlacement, type ArchitectGoal } from './architect';
import { boardFeatures, scoreFeatures, type BotWeights, type SurfaceFeatures } from './evaluate';
import {
  placementCells, placementTSpin, reachablePlacements, spawnPose, type Placement, type Pose,
} from './placement';
import type { BotProfile } from './profiles';

export interface SearchRequest {
  rotationMode?: RotationMode;
  /** Projected-3D play: search every facing Tilt can reach, for this piece and the preview. */
  tilt?: boolean;
  cells: Uint8Array;
  dimensions: BoardDimensions;
  activeType: PieceType;
  activePose: Pose;
  /** Landing-clock age inferred from the frames already observed for this piece. */
  elapsedLockTicks?: number;
  /** The piece a hold would bring out, or null when holding is not worth offering. */
  holdCandidate: PieceType | null;
  /** True when holding would bank the falling piece and draw the first preview instead. */
  holdEmpty: boolean;
  holdLocked: boolean;
  /** Preview types, in order. Empty under Blackout, which simply removes the lookahead. */
  preview: readonly PieceType[];
  lane: number;
  laneCount: number;
  /** Cell indices another pilot's ghost is sitting on. */
  ghosts: ReadonlySet<number>;
  profile: BotProfile;
  /** The same current goal/progress exposed to a human, never the private objective bag. */
  architect?: ArchitectGoal;
}

export interface RankedPlacement {
  placement: Placement;
  score: number;
  /** Cells this placement would take from another pilot's landing spot. */
  overlap: number;
}

interface ScoredPlacement extends RankedPlacement {
  nextArchitect?: ArchitectGoal | null;
}

/**
 * Scratch space for the search. Candidates settle into a borrowed buffer instead of
 * cloning a grid apiece, which is the difference between a few hundred bytes of garbage
 * per piece and a couple of megabytes.
 */
class Workbench {
  private readonly buffers: Uint8Array[] = [];
  private readonly size: number;
  private depth = 0;

  constructor(size: number) {
    this.size = size;
  }

  borrow(): Uint8Array {
    const buffer = (this.buffers[this.depth] ??= new Uint8Array(this.size));
    this.depth++;
    return buffer;
  }

  release(): void {
    this.depth--;
  }
}

/** Locks a placement into `out` and collapses any full rows, returning how many went. */
function settleInto(
  cells: Uint8Array,
  dimensions: BoardDimensions,
  placement: Placement,
  out: Uint8Array,
): number {
  const { width, height } = dimensions;
  out.set(cells);

  const value = PIECES[placement.type].value;
  for (const cell of placementCells(placement)) {
    const x = placement.x + cell.x;
    const y = placement.y + cell.y;
    if (x >= 0 && x < width && y >= 0 && y < height) out[y * width + x] = value;
  }

  let writeY = height - 1;
  let cleared = 0;
  for (let readY = height - 1; readY >= 0; readY--) {
    let full = true;
    for (let x = 0; x < width; x++) {
      if (out[readY * width + x] === 0) {
        full = false;
        break;
      }
    }
    if (full) {
      cleared++;
      continue;
    }
    if (writeY !== readY) out.copyWithin(writeY * width, readY * width, (readY + 1) * width);
    writeY--;
  }
  if (cleared > 0) out.fill(0, 0, (writeY + 1) * width);
  return cleared;
}

function lowestCellY(placement: Placement): number {
  let lowest = placement.y;
  for (const cell of placementCells(placement)) {
    const y = placement.y + cell.y;
    if (y > lowest) lowest = y;
  }
  return lowest;
}

export function overlapWith(
  placement: Placement,
  width: number,
  ghosts: ReadonlySet<number>,
): number {
  if (ghosts.size === 0) return 0;

  let count = 0;
  for (const cell of placementCells(placement)) {
    if (ghosts.has((placement.y + cell.y) * width + placement.x + cell.x)) count++;
  }
  return count;
}

function scoreOf(
  cells: Uint8Array,
  dimensions: BoardDimensions,
  placement: Placement,
  rowsCleared: number,
  weights: BotWeights,
  ghosts: ReadonlySet<number>,
  features = boardFeatures(cells, dimensions),
): number {
  return scoreFeatures(
    {
      ...features,
      landingHeight: dimensions.height - lowestCellY(placement),
      rowsCleared,
      overCeiling: Math.max(0, features.maxHeight - dimensions.visibleHeight),
      overlap: overlapWith(placement, dimensions.width, ghosts),
    },
    weights,
  );
}

function evaluateCandidate(
  cells: Uint8Array,
  settled: Uint8Array,
  placement: Placement,
  rowsCleared: number,
  request: SearchRequest,
  goal: ArchitectGoal | null | undefined,
  before: SurfaceFeatures | undefined,
): ScoredPlacement {
  const { dimensions, profile, ghosts } = request;
  if (request.architect && (lowestCellY(placement) < dimensions.visibleTop ||
    collides({ cells, dimensions }, placement.type, placement.rotation, placement.x, placement.y, placement.orientation))) {
    return { placement, score: Number.NEGATIVE_INFINITY, overlap: overlapWith(placement, dimensions.width, ghosts) };
  }
  const features = boardFeatures(settled, dimensions);
  const score = scoreOf(settled, dimensions, placement, rowsCleared, profile.weights, ghosts, features);
  const overlap = overlapWith(placement, dimensions.width, ghosts);
  if (!goal || !before) return { placement, score, overlap };
  const result = evaluateArchitectPlacement(goal, {
    lines: rowsCleared,
    tSpin: placementTSpin({ cells, dimensions }, placement, request.rotationMode),
    perfectClear: rowsCleared > 0 && features.maxHeight === 0,
    settledGrid: { dimensions, cells: settled },
  }, before, features, profile.weights, profile.skilledMoves);
  return { placement, score: score + result.adjustment, overlap, nextArchitect: result.next };
}

/**
 * Beam search over the preview. Every ply is scored on its own merits and the totals add
 * up, so a placement that sets up a clear two pieces away can outweigh one that looks
 * better right now. The beam halves with depth, which is what keeps Ace affordable.
 */
function bestLine(
  cells: Uint8Array,
  request: SearchRequest,
  preview: readonly PieceType[],
  depth: number,
  beam: number,
  bench: Workbench,
  goal?: ArchitectGoal | null,
): number {
  const type = preview[0];
  if (depth <= 0 || type === undefined) return 0;

  const { dimensions, profile, ghosts } = request;
  const grid = { dimensions, cells };
  const pose = spawnPose(type, grid, request.lane, request.laneCount, request.tilt === true);
  if (collides(grid, type, pose.rotation, pose.x, pose.y)) return Number.NEGATIVE_INFINITY;
  const scratch = bench.borrow();

  const before = goal ? boardFeatures(cells, dimensions) : undefined;
  const ranked: ScoredPlacement[] = [];
  for (const placement of reachablePlacements(
    grid, type, pose, false, false, 1, 0, request.rotationMode, false, request.tilt === true,
  )) {
    const rowsCleared = settleInto(cells, dimensions, placement, scratch);
    // Ordinary preview plies need a score, not another reservation count.
    ranked.push(request.architect
      ? evaluateCandidate(cells, scratch, placement, rowsCleared, request, goal, before)
      : {
        placement,
        score: scoreOf(scratch, dimensions, placement, rowsCleared, profile.weights, ghosts),
        overlap: 0,
      });
  }
  ranked.sort((a, b) => b.score - a.score);

  // An unplayable preview is a block-out, not a free end to the search.
  let best = Number.NEGATIVE_INFINITY;
  for (const candidate of ranked.slice(0, Math.max(1, beam))) {
    settleInto(cells, dimensions, candidate.placement, scratch);
    const total =
      candidate.score +
      bestLine(
        scratch,
        request,
        preview.slice(1),
        depth - 1,
        Math.max(1, Math.floor(beam / 2)),
        bench,
        candidate.nextArchitect,
      );
    if (total > best) best = total;
  }

  bench.release();
  return best;
}

/** Ranked placements for the piece in play, best first. */
export function rankPlacements(request: SearchRequest): RankedPlacement[] {
  const { cells, dimensions, profile, ghosts } = request;
  const grid = { dimensions, cells };
  const spinLandings = request.architect?.current === 'twist' || request.architect?.current === 'momentum';
  const tilt = request.tilt === true;

  const candidates = reachablePlacements(
    grid, request.activeType, request.activePose, false, profile.skilledMoves,
    profile.moveIntervalTicks, request.elapsedLockTicks, request.rotationMode, spinLandings, tilt,
  );
  if (!request.holdLocked && request.holdCandidate) {
    const pose = spawnPose(request.holdCandidate, grid, request.lane, request.laneCount, tilt);
    if (!collides(grid, request.holdCandidate, pose.rotation, pose.x, pose.y)) {
      candidates.push(...reachablePlacements(grid, request.holdCandidate, pose, true, profile.skilledMoves, profile.moveIntervalTicks, 0, request.rotationMode, spinLandings, tilt));
    }
  }

  const bench = new Workbench(cells.length);
  const scratch = bench.borrow();

  const before = request.architect ? boardFeatures(cells, dimensions) : undefined;
  const scored: ScoredPlacement[] = candidates.map((placement) => {
    const rowsCleared = settleInto(cells, dimensions, placement, scratch);
    if (request.architect) {
      return evaluateCandidate(cells, scratch, placement, rowsCleared, request, request.architect, before);
    }
    return {
      placement,
      score: scoreOf(scratch, dimensions, placement, rowsCleared, profile.weights, ghosts),
      overlap: overlapWith(placement, dimensions.width, ghosts),
    };
  });

  // A pilot's ghost is their reservation. A good bot leaves it alone outright rather than
  // pricing it in, and only takes it when the board offers nowhere else at all.
  const spared = profile.avoidGhosts ? scored.filter((entry) => entry.overlap === 0) : scored;
  const ranked = (spared.length > 0 ? spared : scored).sort((a, b) => b.score - a.score);

  if (profile.lookahead <= 0 || request.preview.length === 0) {
    bench.release();
    return ranked;
  }

  // Only the shortlist is worth looking past; the rest cannot come back from that far behind.
  const shortlist = ranked.slice(0, Math.max(1, profile.beamWidth));
  for (const candidate of shortlist) {
    settleInto(cells, dimensions, candidate.placement, scratch);
    // Holding from an empty slot draws the first preview, so that piece is no longer next.
    const preview =
      candidate.placement.fromHold && request.holdEmpty
        ? request.preview.slice(1)
        : request.preview;
    candidate.score += bestLine(
      scratch,
      request,
      preview,
      profile.lookahead,
      profile.beamWidth,
      bench,
      candidate.nextArchitect,
    );
  }
  shortlist.sort((a, b) => b.score - a.score);

  bench.release();
  return [...shortlist, ...ranked.slice(shortlist.length)];
}

/** Always a best-scoring placement, with optional seeded variety among tied landings. */
export function choosePlacement(request: SearchRequest, rng?: Rng): Placement | null {
  const ranked = rankPlacements(request);
  const best = ranked[0];
  if (!best) return null;
  if (!rng) return best.placement;

  // Only the beam has lookahead scores; the tail still has immediate scores.
  const limit = request.profile.lookahead > 0 && request.preview.length > 0
    ? Math.max(1, request.profile.beamWidth)
    : ranked.length;
  const tied: Placement[] = [];
  const seen = new Set<string>();
  for (const { placement, score } of ranked.slice(0, limit)) {
    if (score !== best.score) break;

    // Equivalent rotations should not weight a landing twice or replace its first route.
    const cells = placementCells(placement)
      .map((cell) => (placement.y + cell.y) * request.dimensions.width + placement.x + cell.x)
      .sort((a, b) => a - b);
    // Swapping an identical held piece is redundant; an empty hold advances the preview.
    const key = `${placement.type}:${placement.fromHold && request.holdEmpty}:${cells.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tied.push(placement);
  }

  return tied.length > 1 ? tied[nextInt(rng, tied.length)] : best.placement;
}
