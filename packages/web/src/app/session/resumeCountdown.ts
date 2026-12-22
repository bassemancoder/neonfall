/** Whole seconds shown before play begins. */
export const COUNTDOWN_SECONDS = 3;

export interface CountdownStep {
  /** The number on screen, counting down to one, or null once the count is spent. */
  showing: number | null;
  /** True on the frame a new number comes up, which is what the cue sounds on. */
  turned: boolean;
  /** True on the single frame the count reaches zero and play should begin. */
  finished: boolean;
}

const IDLE: CountdownStep = { showing: null, turned: false, finished: false };

/**
 * The presentation-only wait before play begins. Consume elapsed seconds independently
 * of animation frame caps and simulation ticks, reporting completion only once.
 */
export class ResumeCountdown {
  private remaining = 0;
  private showing: number | null = null;

  get active(): boolean {
    return this.showing !== null;
  }

  /** The number on screen, or null when nothing is counting. */
  get value(): number | null {
    return this.showing;
  }

  /** Restarts the count from the top. Returns the first number to show. */
  start(seconds: number = COUNTDOWN_SECONDS): number {
    this.remaining = Math.max(0, seconds);
    this.showing = Math.max(1, Math.ceil(this.remaining));
    return this.showing;
  }

  cancel(): void {
    this.remaining = 0;
    this.showing = null;
  }

  /** Advances by one frame. Returns what changed, so the caller need not diff it. */
  advance(delta: number): CountdownStep {
    if (this.showing === null) return IDLE;

    this.remaining -= Math.max(delta, 0);

    if (this.remaining <= 0) {
      this.remaining = 0;
      this.showing = null;
      return { showing: null, turned: false, finished: true };
    }

    const next = Math.ceil(this.remaining);
    if (next === this.showing) return { showing: this.showing, turned: false, finished: false };

    this.showing = next;
    return { showing: next, turned: true, finished: false };
  }
}
