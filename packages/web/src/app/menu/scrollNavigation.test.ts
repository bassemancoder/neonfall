import { describe, expect, it } from 'vitest';
import { canScroll, remainingScroll } from './scrollNavigation';

const panel = (scrollTop: number, scrollHeight = 1000, clientHeight = 400) =>
  ({ scrollTop, scrollHeight, clientHeight });

describe('menu scroll navigation', () => {
  it('reports the room left toward the pressed edge', () => {
    expect(remainingScroll(panel(0), 100)).toBe(600);
    expect(remainingScroll(panel(0), -100)).toBe(0);
    expect(remainingScroll(panel(250), 100)).toBe(350);
    expect(remainingScroll(panel(250), -100)).toBe(250);
    expect(remainingScroll(panel(600), 100)).toBe(0);
    expect(remainingScroll(panel(600), -100)).toBe(600);
  });

  it('keeps scrolling until the panel reaches its edge', () => {
    expect(canScroll(panel(0), 100)).toBe(true);
    expect(canScroll(panel(598), 100)).toBe(true);
    expect(canScroll(panel(599), 100)).toBe(false);
    expect(canScroll(panel(1), -100)).toBe(false);
    expect(canScroll(panel(2), -100)).toBe(true);
  });

  it('releases focus at the exact edge and on a sub-pixel remainder', () => {
    expect(canScroll(panel(600), 100)).toBe(false);
    expect(canScroll(panel(599.5), 100)).toBe(false);
    expect(canScroll(panel(0), -100)).toBe(false);
    expect(canScroll(panel(0.5), -100)).toBe(false);
  });

  it('never traps focus in a panel that cannot scroll at all', () => {
    const short = panel(0, 400, 400);
    expect(canScroll(short, 100)).toBe(false);
    expect(canScroll(short, -100)).toBe(false);
    // Rounded layouts can report a taller content box by a fraction of a pixel.
    expect(canScroll(panel(0, 400.6, 400), 100)).toBe(false);
  });

  it('clamps overscrolled positions rather than reporting negative room', () => {
    expect(remainingScroll(panel(900), 100)).toBe(0);
    expect(remainingScroll(panel(-40), -100)).toBe(0);
    expect(canScroll(panel(900), 100)).toBe(false);
    expect(canScroll(panel(-40), 100)).toBe(true);
  });
});
