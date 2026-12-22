import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Grid } from '@neonfall/core/engine/board';
import { TACTICS_ANIMATION_MS, type TacticsOutcome } from '@neonfall/core/engine/tactics';
import { loadSettings } from '../persistence';
import { prefersReducedMotion } from '../platform/reducedMotion';
import { tacticsAnimation, type PlayingAnimation } from './animation';
import type { LandedAwards } from './draft';

/** How long a landed turn's points stay on the score chips: the animation, and never less than its usual length. */
export function landedDuration(animationMs: number | null): number {
  return Math.max(animationMs ?? 0, TACTICS_ANIMATION_MS);
}

/**
 * The burn or clear the last turn caused, while it plays, and the points it gave each seat. `start`
 * plays nothing for plain locks or under reduced motion, so callers can wait on `playing` without
 * special cases; the points still show for `landedDuration`.
 */
export function useTurnAnimation(): {
  playing: PlayingAnimation | null;
  landed: LandedAwards | null;
  start: (before: Grid, outcome: TacticsOutcome) => void;
  stop: () => void;
} {
  const [playing, setPlaying] = useState<PlayingAnimation | null>(null);
  const [landed, setLanded] = useState<LandedAwards | null>(null);
  const timer = useRef<number | null>(null);
  const landedTimer = useRef<number | null>(null);
  const landings = useRef(0);
  const reducedMotion = useMemo(() => prefersReducedMotion(loadSettings().reduceMotion), []);

  const clear = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    if (landedTimer.current !== null) window.clearTimeout(landedTimer.current);
    timer.current = null;
    landedTimer.current = null;
  }, []);

  const stop = useCallback(() => {
    clear();
    setPlaying(null);
    setLanded(null);
  }, [clear]);

  const start = useCallback((before: Grid, outcome: TacticsOutcome) => {
    const run = reducedMotion ? null : tacticsAnimation(before, outcome);
    clear();
    setLanded({ id: ++landings.current, awards: outcome.awards });
    landedTimer.current = window.setTimeout(() => {
      landedTimer.current = null;
      setLanded(null);
    }, landedDuration(run?.duration ?? null));
    if (!run) {
      setPlaying(null);
      return;
    }
    setPlaying({ run, startedAt: performance.now() });
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setPlaying(null);
    }, run.duration);
  }, [reducedMotion, clear]);

  useEffect(() => clear, [clear]);

  return { playing, landed, start, stop };
}
