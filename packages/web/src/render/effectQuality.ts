/** Share of the device pixel ratio drawn at an effect quality; resolution is the cheapest big saving. */
export function renderScaleFor(quality: number): number {
  return Math.min(1, 0.45 + 0.6 * quality);
}
