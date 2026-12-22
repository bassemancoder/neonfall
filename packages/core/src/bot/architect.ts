import {
  architectPlacementProgress, architectSurface, BLUEPRINTS,
  type ArchitectPlacement, type ArchitectSnapshot,
} from '../engine/architect';
import { collides, type Grid } from '../engine/board';
import { detectTSpin } from '../engine/scoring';
import type { BotWeights, SurfaceFeatures } from './evaluate';

export type ArchitectGoal = Pick<ArchitectSnapshot, 'current' | 'progress'>;

/** Conventional full-spin pockets only; finding one never grants a move or a clear. */
function spinSetup(grid: Grid, maxHeight: number): number {
  const { width, height } = grid.dimensions;
  let pockets = 0;
  for (let y = Math.max(0, height - Math.min(10, maxHeight + 2)); y < height - 2; y++) {
    for (let x = -1; x < width - 1; x++) {
      if (!collides(grid, 'T', 2, x, y) && detectTSpin(grid, 2, x, y, true, 0) === 'full') {
        if (++pockets === 2) return 32;
      }
    }
  }
  return pockets * 16;
}

/** One step of blueprint progress outscores any ordinary placement bonus, including a four-line clear. */
const GOAL_STEP = 160;
const GOAL_COMPLETION = 320;
/** Progress may be bought with a buried cell, but never for free. */
const GOAL_HOLE_COST = 96;

/**
 * Add goal-directed preferences to ordinary endless stacking. Only the current public
 * goal is forecast: after completing it, deeper plies return to survival, not a guessed
 * successor. Neither speed bonuses nor the private objective stream affect planning.
 */
export function evaluateArchitectPlacement(
  goal: ArchitectGoal,
  outcome: ArchitectPlacement,
  before: SurfaceFeatures,
  after: SurfaceFeatures,
  weights: BotWeights,
  skilledMoves: boolean,
): { adjustment: number; next: ArchitectGoal | null } {
  const progress = architectPlacementProgress(goal, outcome);
  const target = BLUEPRINTS[goal.current].target;
  const complete = progress >= target;
  const next = complete ? null : { current: goal.current, progress };
  const { visibleHeight } = outcome.settledGrid.dimensions;
  // Chase the blueprint at full weight until the stack is genuinely near the ceiling.
  const safety = Math.max(0, Math.min(1, (visibleHeight - after.maxHeight) / (visibleHeight * 0.3)));
  const gainedHoles = Math.max(0, after.holes - before.holes);
  const advance = Math.min(target, progress) - goal.progress;
  let reward = advance > 0 ? Math.min(GOAL_STEP * 3, advance * GOAL_STEP) + (complete ? GOAL_COMPLETION : 0)
    : Math.max(-GOAL_STEP * 2, advance * GOAL_STEP);
  if (gainedHoles > 0 && reward > 0) reward = Math.max(0, reward - gainedHoles * GOAL_HOLE_COST);

  let setup = 0;
  const wellGoal = goal.current === 'tower' || goal.current === 'momentum';
  if (wellGoal) setup = after.fourLineWell * 6;
  else {
    // A blanket four-line preference otherwise overwhelms singles, flatness and spin goals.
    setup -= weights.fourLineWell * after.fourLineWell;
    if (outcome.lines === 4) setup -= weights.fourLineClear;
  }
  switch (goal.current) {
    case 'twist':
      if (skilledMoves && gainedHoles <= 1) setup += spinSetup(outcome.settledGrid, after.maxHeight);
      break;
    case 'roofline': {
      const surface = architectSurface(outcome.settledGrid);
      setup -= Math.min(60, (surface.maxHeight - surface.minHeight) * 6);
      break;
    }
    case 'lowProfile':
    case 'cleanSlate':
      setup -= Math.min(80, after.maxHeight * 6 + after.holes * 4);
      break;
    case 'foundation':
    case 'precision':
    case 'reinforcement':
    case 'rhythm':
    case 'tower':
    case 'momentum':
      break;
  }
  if (gainedHoles > 0) setup = Math.min(setup, 16);
  return { adjustment: safety * (reward + Math.max(-220, Math.min(120, setup))), next };
}
