/** A frame slower than this missed 60 Hz (about 54 fps, leaving room for timer jitter). */
const SLOW_FRAME = 1.12 / 60;
/** Longer gaps are a hidden tab, a stall or a pause, not drawing cost. */
const MAX_FRAME = 0.25;
/** Frames ignored at the start of a match, while the worker, fonts and sprites settle. */
const WARM_UP_FRAMES = 90;
const WINDOW_FRAMES = 30;
/** Share of a window's frames that must miss before effects step down. */
const SLOW_SHARE = 0.25;
const STEP = 0.25;
export const MIN_EFFECT_QUALITY = 0.25;

/**
 * Lowers cosmetic effect quality while frames miss 60 Hz. It only ever steps down within a match, so
 * effects never flicker back and forth; the starting level comes from the caller (full when omitted).
 */
export class FrameGovernor {
  quality: number;
  /** Frames judged after the warm-up, so a short or calm match is not mistaken for evidence. */
  judged = 0;
  /** Windows that missed 60 Hz, including at the floor where nothing more can be lowered. */
  missedWindows = 0;
  private seen = 0;
  private frames = 0;
  private slow = 0;

  constructor(quality = 1) {
    this.quality = Math.min(1, Math.max(MIN_EFFECT_QUALITY, quality));
  }

  /** Records one frame's interval in seconds; returns true when the quality changed. */
  observe(delta: number, discontinuity = false): boolean {
    if (discontinuity || !(delta > 0) || delta > MAX_FRAME) return false;
    if (++this.seen <= WARM_UP_FRAMES) return false;
    this.judged++;
    this.frames++;
    if (delta > SLOW_FRAME) this.slow++;
    if (this.frames < WINDOW_FRAMES) return false;
    const missing = this.slow / this.frames >= SLOW_SHARE;
    this.frames = 0;
    this.slow = 0;
    if (!missing) return false;
    this.missedWindows++;
    if (this.quality <= MIN_EFFECT_QUALITY) return false;
    this.quality = Math.max(MIN_EFFECT_QUALITY, this.quality - STEP);
    return true;
  }
}
