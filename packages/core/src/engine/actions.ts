export const INPUT_ACTIONS = [
  'moveLeft',
  'moveRight',
  'moveDown',
  'rotateCw',
  'rotateCcw',
  'rotateFlip',
  'tilt',
  'softDropStart',
  'softDropStop',
  'hardDrop',
  'hold',
] as const;

export type InputAction = (typeof INPUT_ACTIONS)[number];

/** Matches the live connection's burst ceiling, including zero-ARR moves and touch drags. */
export const MAX_INPUT_ACTIONS_PER_TICK = 240;

export interface TickInputBudgetCheckpoint {
  actions: number;
  hardDropped: boolean;
}

/** One budget per player per simulation tick, not per message or replay frame. */
export class TickInputBudget {
  private actions = 0;
  private hardDropped = false;

  static restore(checkpoint: TickInputBudgetCheckpoint): TickInputBudget {
    if (!checkpoint || Object.keys(checkpoint).length !== 2 ||
      !Object.hasOwn(checkpoint, 'actions') || !Object.hasOwn(checkpoint, 'hardDropped') ||
      !Number.isInteger(checkpoint.actions) || checkpoint.actions < 0 ||
      checkpoint.actions > MAX_INPUT_ACTIONS_PER_TICK || typeof checkpoint.hardDropped !== 'boolean' ||
      (checkpoint.hardDropped && checkpoint.actions === 0)) {
      throw new Error('Invalid input budget checkpoint');
    }
    const budget = new TickInputBudget();
    budget.actions = checkpoint.actions;
    budget.hardDropped = checkpoint.hardDropped;
    return budget;
  }

  checkpoint(): TickInputBudgetCheckpoint {
    return { actions: this.actions, hardDropped: this.hardDropped };
  }

  accept(action: InputAction): boolean {
    if (this.actions >= MAX_INPUT_ACTIONS_PER_TICK) return false;
    if (action === 'hardDrop' && this.hardDropped) return false;
    this.actions++;
    if (action === 'hardDrop') this.hardDropped = true;
    return true;
  }
}

/** Inputs are stamped with the tick they apply to so a replay can reproduce them exactly. */
export interface TickedInput {
  tick: number;
  action: InputAction;
}
