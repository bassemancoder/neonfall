import { useDrag } from '@use-gesture/react';
import type { TouchControls } from './TouchControls';

/** The recognizer mounts with the keyed play field; game-specific state belongs to its session. */
export function useTouchControls(
  target: React.RefObject<HTMLElement | null>,
  controls: () => TouchControls | null,
): void {
  useDrag(
    ({ first, last, movement: [mx, my], velocity: [, vy], direction: [, dy], touches, event }) => {
      controls()?.handle({ first, last, mx, my, vy, dy, touches }, event);
    },
    {
      target,
      // Keep tracking releases during pause/game over; only interpretation is disabled.
      eventOptions: { passive: false },
      filterTaps: false,
      threshold: 0,
    },
  );
}
