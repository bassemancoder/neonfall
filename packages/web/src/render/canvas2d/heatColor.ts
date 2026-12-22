const STOPS = [[0, 240, 255], [255, 43, 214], [255, 196, 40]] as const;
const STEPS = 16;
const HEAT_VISIBLE = 0.1;
/** Heat over which a glow fades in from nothing to its floor. */
const HEAT_FADE_IN = 0.25;

const PALETTE: readonly string[] = Array.from({ length: STEPS + 1 }, (_, index) => {
  const position = (index / STEPS) * (STOPS.length - 1);
  const from = STOPS[Math.min(Math.floor(position), STOPS.length - 2)]!;
  const to = STOPS[Math.min(Math.floor(position) + 1, STOPS.length - 1)]!;
  const mix = position - Math.min(Math.floor(position), STOPS.length - 2);
  const channel = (i: 0 | 1 | 2): string => Math.round(from[i] + (to[i] - from[i]) * mix).toString(16).padStart(2, '0');
  // Hex, because withAlpha only parses #rrggbb.
  return `#${channel(0)}${channel(1)}${channel(2)}`;
});

/** Streak heat (0..1) as cyan, then magenta, then gold; cached so frames build no strings. */
export function heatColor(heat: number): string {
  return PALETTE[Math.round(Math.min(Math.max(heat, 0), 1) * STEPS)]!;
}

/** Glow strength for a heat, easing in from zero so the colour never pops on. */
export function heatGlow(heat: number): number {
  if (heat <= HEAT_VISIBLE) return 0;
  const ramp = Math.min(1, (heat - HEAT_VISIBLE) / HEAT_FADE_IN);
  return ramp * ramp * (3 - 2 * ramp) * Math.min(1, 0.35 + heat * 0.75);
}

/** A slow pulse once hot, quicker when on fire; steady under reduced motion. */
export function heatBreathe(heat: number, phase: number, reducedMotion: boolean): number {
  return heat >= 0.6 && !reducedMotion ? 0.75 + 0.25 * Math.sin(phase * (heat >= 0.85 ? 7 : 4)) : 1;
}
