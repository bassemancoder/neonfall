export interface RacePass {
  /** Stable while the run lasts. */
  key: string;
  name: string;
  /** The player's own earlier best rather than another player. */
  best: boolean;
}

/** The live Daily race during a ranked Daily Marathon; text arrives formatted, so the renderer never translates. */
export interface RaceFrame {
  /** Rivals passed since the previous frame, each delivered once. */
  passed: readonly RacePass[];
}
