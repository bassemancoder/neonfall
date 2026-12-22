/** The vertical scrolling state a menu panel exposes to controller navigation. */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Pixels the panel can still travel before the edge the press moves toward. */
export function remainingScroll(metrics: ScrollMetrics, amount: number): number {
  const maximum = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  const top = Math.min(Math.max(metrics.scrollTop, 0), maximum);
  return Math.max(0, amount < 0 ? top : maximum - top);
}

/**
 * Whether a press should scroll the panel rather than move focus. Sub-pixel remainders are
 * treated as the edge, so a rounded layout cannot trap focus inside a scrolling region.
 */
export function canScroll(metrics: ScrollMetrics, amount: number): boolean {
  return amount !== 0 && remainingScroll(metrics, amount) > 1;
}
