export type ShiftDirection = -1 | 0 | 1;

/** Enough to cross any board in one tick when auto repeat is set to zero. */
const SLIDE_TO_WALL_CELLS = 32;

export interface AutoRepeatConfig {
  dasTicks: number;
  arrTicks: number;
  /** When false, a held key moves once and never slides. */
  enabled?: boolean;
}

/**
 * Delayed auto shift, counted in ticks so held movement replays identically.
 * An ARR of zero means the piece slides to the wall in a single tick.
 */
export class AutoRepeat {
  private direction: ShiftDirection = 0;
  private elapsed = 0;
  private charged = false;
  private sinceRepeat = 0;
  private config: AutoRepeatConfig;

  constructor(config: AutoRepeatConfig) {
    this.config = config;
  }

  configure(config: AutoRepeatConfig): void {
    this.config = config;
  }

  get active(): ShiftDirection {
    return this.direction;
  }

  /**
   * Returns true when the caller should emit one immediate move. `credit` is the part of the
   * next delivered ticks, possibly fractional, that ran before the press and must not count.
   */
  press(direction: -1 | 1, credit = 0): boolean {
    if (this.direction === direction) return false;
    this.direction = direction;
    this.elapsed = -Math.max(0, credit);
    this.charged = false;
    this.sinceRepeat = 0;
    return true;
  }

  release(direction: -1 | 1): void {
    if (this.direction === direction) this.reset();
  }

  reset(): void {
    this.direction = 0;
    this.elapsed = 0;
    this.charged = false;
    this.sinceRepeat = 0;
  }

  /** Number of moves to emit for the elapsed ticks. */
  tick(ticks = 1): number {
    if (this.direction === 0) return 0;
    if (this.config.enabled === false) return 0;

    let moves = 0;
    for (let tick = 0; tick < ticks; tick++) {
      this.elapsed++;
      if (this.elapsed < this.config.dasTicks) continue;

      if (this.config.arrTicks <= 0) {
        moves = SLIDE_TO_WALL_CELLS;
        continue;
      }
      if (!this.charged) {
        this.charged = true;
        moves++;
        continue;
      }

      this.sinceRepeat++;
      if (this.sinceRepeat >= this.config.arrTicks) {
        this.sinceRepeat = 0;
        moves++;
      }
    }
    return moves;
  }
}
