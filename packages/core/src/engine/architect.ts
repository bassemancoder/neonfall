import { TICKS_PER_SECOND } from './constants';
import type { Grid } from './board';
import { isDifficult, type TSpin } from './scoring';
import { cloneRng, createRng, shuffleInPlace, type Rng } from './rng';

/** Catalog display order; gameplay deals a seeded shuffle of this complete set. */
export const BLUEPRINT_IDS = Object.freeze([
  'foundation', 'tower', 'precision', 'twist', 'reinforcement',
  'roofline', 'rhythm', 'momentum', 'lowProfile', 'cleanSlate',
] as const);
export type BlueprintId = (typeof BLUEPRINT_IDS)[number];
export const ROOFLINE_MAX_SPREAD = 2;
export const LOW_PROFILE_MAX_HEIGHT = 6;
/** Charged once when a blueprint runs out of time. Initial playtest tuning, not proven balance. */
export const EXPIRY_PENALTY = 250;

interface Blueprint {
  readonly target: number;
  readonly baseReward: number;
  readonly maxSpeedBonus: number;
  readonly windowTicks: number;
}

function blueprint(target: number, windowSeconds: number): Blueprint {
  return Object.freeze({ target, baseReward: 500, maxSpeedBonus: 500, windowTicks: windowSeconds * TICKS_PER_SECOND });
}

/** Fixed first-playtest tuning, not a difficulty ladder or a balance claim. */
export const BLUEPRINTS: Readonly<Record<BlueprintId, Blueprint>> = Object.freeze({
  foundation: blueprint(6, 60),
  tower: blueprint(1, 90),
  precision: blueprint(3, 60),
  twist: blueprint(1, 120),
  reinforcement: blueprint(2, 75),
  roofline: blueprint(1, 60),
  rhythm: blueprint(2, 45),
  momentum: blueprint(2, 120),
  lowProfile: blueprint(3, 45),
  cleanSlate: blueprint(1, 180),
});

export function nextBlueprint(state: ArchitectState): BlueprintId {
  return state.remaining[0]!;
}

export interface BlueprintCompletion {
  readonly blueprint: BlueprintId;
  readonly reward: number;
  readonly tick: number;
}

export interface BlueprintExpiry {
  readonly blueprint: BlueprintId;
  readonly penalty: number;
  readonly tick: number;
}

export interface ArchitectState {
  readonly current: BlueprintId;
  readonly remaining: readonly BlueprintId[];
  readonly rng: Rng;
  readonly progress: number;
  readonly activatedAtTick: number;
  readonly completed: number;
  readonly lastCompletion: BlueprintCompletion | null;
  readonly expired: number;
  readonly lastExpiry: BlueprintExpiry | null;
}

export interface ArchitectSnapshot {
  readonly current: BlueprintId;
  readonly next: BlueprintId;
  readonly progress: number;
  readonly target: number;
  readonly baseReward: number;
  readonly speedBonus: number;
  readonly maxSpeedBonus: number;
  readonly remainingTicks: number;
  readonly completed: number;
  readonly lastCompletion: BlueprintCompletion | null;
  readonly expired: number;
  readonly lastExpiry: BlueprintExpiry | null;
}

function shuffledBlueprints(rng: Rng): BlueprintId[] {
  const shuffled = [...BLUEPRINT_IDS];
  shuffleInPlace(rng, shuffled);
  return shuffled;
}

export function createArchitectState(seed: number): ArchitectState {
  const rng = createRng((seed ^ 0xa511e9b3) >>> 0);
  const order = shuffledBlueprints(rng);
  return {
    current: order[0]!, remaining: order.slice(1), rng,
    progress: 0, activatedAtTick: 0, completed: 0, lastCompletion: null,
    expired: 0, lastExpiry: null,
  };
}

export function cloneArchitectState(state: ArchitectState): ArchitectState {
  return {
    ...state, remaining: [...state.remaining], rng: cloneRng(state.rng),
    lastCompletion: state.lastCompletion ? { ...state.lastCompletion } : null,
    lastExpiry: state.lastExpiry ? { ...state.lastExpiry } : null,
  };
}

export function blueprintSpeedBonus(blueprint: BlueprintId, elapsedTicks: number): number {
  const { maxSpeedBonus, windowTicks } = BLUEPRINTS[blueprint];
  return Math.floor(maxSpeedBonus * Math.max(0, windowTicks - elapsedTicks) / windowTicks);
}

/** Active ticks left before the current blueprint expires; the speed bonus decays over the same window. */
export function architectRemainingTicks(state: Pick<ArchitectState, 'current' | 'activatedAtTick'>, tick: number): number {
  return Math.max(0, BLUEPRINTS[state.current].windowTicks - (tick - state.activatedAtTick));
}

export function architectExpired(state: Pick<ArchitectState, 'current' | 'activatedAtTick'>, tick: number): boolean {
  return architectRemainingTicks(state, tick) === 0;
}

/** Consumes the current blueprint and activates its successor, dealing a fresh bag when this one empties. */
function activateNext(state: ArchitectState, tick: number): Pick<ArchitectState, 'current' | 'remaining' | 'rng' | 'progress' | 'activatedAtTick'> {
  const rng = cloneRng(state.rng);
  const current = nextBlueprint(state);
  // Deal the next bag while activating this bag's final objective, so its preview is stable.
  const remaining = state.remaining.length === 1 ? shuffledBlueprints(rng) : state.remaining.slice(1);
  return { current, remaining, rng, progress: 0, activatedAtTick: tick };
}

/** Called once the current blueprint's window elapses without completion. */
export function expireArchitect(state: ArchitectState, tick: number): { state: ArchitectState; penalty: number } {
  return {
    state: {
      ...state,
      ...activateNext(state, tick),
      expired: state.expired + 1,
      lastExpiry: { blueprint: state.current, penalty: EXPIRY_PENALTY, tick },
    },
    penalty: EXPIRY_PENALTY,
  };
}

export interface ArchitectPlacement {
  readonly lines: number;
  readonly tSpin: TSpin;
  readonly perfectClear: boolean;
  /** Hypothetical collapsed stack at the lock tick, not the still-flashing clear rows. */
  readonly settledGrid: Grid;
}

export function architectSurface(grid: Grid): { minHeight: number; maxHeight: number } {
  const { width, height } = grid.dimensions;
  let minHeight = height;
  let maxHeight = 0;
  for (let x = 0; x < width; x++) {
    let y = 0;
    while (y < height && grid.cells[y * width + x] === 0) y++;
    const columnHeight = height - y;
    minHeight = Math.min(minHeight, columnHeight);
    maxHeight = Math.max(maxHeight, columnHeight);
  }
  return { minHeight, maxHeight };
}

export function architectPlacementProgress(
  state: Pick<ArchitectState, 'current' | 'progress'>,
  placement: ArchitectPlacement,
): number {
  const { lines, tSpin, perfectClear, settledGrid } = placement;
  switch (state.current) {
    case 'foundation':
      return state.progress + lines;
    case 'tower':
      return lines === 4 ? 1 : 0;
    case 'precision':
      return state.progress + (lines === 1 ? 1 : 0);
    case 'twist':
      return tSpin === 'full' && lines > 0 ? 1 : 0;
    case 'reinforcement':
      return state.progress + (lines >= 2 ? 1 : 0);
    case 'roofline': {
      const surface = architectSurface(settledGrid);
      return surface.maxHeight - surface.minHeight <= ROOFLINE_MAX_SPREAD ? 1 : 0;
    }
    case 'rhythm':
      return lines > 0 ? state.progress + 1 : 0;
    case 'momentum':
      return lines === 0 ? state.progress : isDifficult(lines, tSpin) ? state.progress + 1 : 0;
    case 'lowProfile':
      return architectSurface(settledGrid).maxHeight <= LOW_PROFILE_MAX_HEIGHT ? state.progress + 1 : 0;
    case 'cleanSlate':
      return lines > 0 && perfectClear ? 1 : 0;
  }
}

/** Called once per accepted placement, after lock-out rejection and before clear delay. */
export function advanceArchitect(
  state: ArchitectState,
  placement: ArchitectPlacement,
  tick: number,
): { state: ArchitectState; reward: number } {
  const blueprint = BLUEPRINTS[state.current];
  const progress = architectPlacementProgress(state, placement);
  if (progress < blueprint.target) return { state: { ...state, progress }, reward: 0 };

  const reward = blueprint.baseReward + blueprintSpeedBonus(state.current, tick - state.activatedAtTick);
  return {
    state: {
      ...state,
      ...activateNext(state, tick),
      completed: state.completed + 1,
      lastCompletion: { blueprint: state.current, reward, tick },
    },
    reward,
  };
}

export function architectSnapshot(state: ArchitectState, tick: number): ArchitectSnapshot {
  const blueprint = BLUEPRINTS[state.current];
  return {
    current: state.current,
    next: nextBlueprint(state),
    progress: state.progress,
    target: blueprint.target,
    baseReward: blueprint.baseReward,
    speedBonus: blueprintSpeedBonus(state.current, tick - state.activatedAtTick),
    maxSpeedBonus: blueprint.maxSpeedBonus,
    remainingTicks: architectRemainingTicks(state, tick),
    completed: state.completed,
    lastCompletion: state.lastCompletion ? { ...state.lastCompletion } : null,
    expired: state.expired,
    lastExpiry: state.lastExpiry ? { ...state.lastExpiry } : null,
  };
}
