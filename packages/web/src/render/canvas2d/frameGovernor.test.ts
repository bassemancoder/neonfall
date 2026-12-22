import { describe, expect, it } from 'vitest';
import { FrameGovernor, MIN_EFFECT_QUALITY } from './frameGovernor';

const SMOOTH = 1 / 60;
const LATE = 1 / 40;

function run(governor: FrameGovernor, frames: number, delta: number | ((index: number) => number)): number {
  let changes = 0;
  for (let index = 0; index < frames; index++) {
    if (governor.observe(typeof delta === 'number' ? delta : delta(index))) changes++;
  }
  return changes;
}

describe('frame governor', () => {
  it('keeps full quality at a steady 60 Hz, and on faster displays', () => {
    const governor = new FrameGovernor();
    expect(run(governor, 600, SMOOTH)).toBe(0);
    expect(run(governor, 600, 1 / 144)).toBe(0);
    expect(governor.quality).toBe(1);
  });

  it('ignores the opening frames, then steps down a quarter per late window to its floor', () => {
    const governor = new FrameGovernor();
    expect(run(governor, 90, LATE)).toBe(0);
    expect(governor.quality).toBe(1);
    run(governor, 30, LATE);
    expect(governor.quality).toBe(0.75);
    run(governor, 600, LATE);
    expect(governor.quality).toBe(MIN_EFFECT_QUALITY);
  });

  it('never steps back up within a match', () => {
    const governor = new FrameGovernor();
    run(governor, 120, LATE);
    run(governor, 6000, SMOOTH);
    expect(governor.quality).toBe(0.75);
  });

  it('starts at a learned level within its bounds and counts the frames it judged', () => {
    expect(new FrameGovernor(0.5).quality).toBe(0.5);
    expect(new FrameGovernor(0).quality).toBe(MIN_EFFECT_QUALITY);
    expect(new FrameGovernor(3).quality).toBe(1);
    const governor = new FrameGovernor(MIN_EFFECT_QUALITY);
    run(governor, 190, SMOOTH);
    governor.observe(2);
    expect(governor.judged).toBe(100);
  });

  it('keeps judging at the floor, so a match that stays slow is never called smooth', () => {
    const governor = new FrameGovernor(MIN_EFFECT_QUALITY);
    expect(run(governor, 690, LATE)).toBe(0);
    expect(governor.quality).toBe(MIN_EFFECT_QUALITY);
    expect(governor.judged).toBe(600);
    expect(governor.missedWindows).toBe(20);
    const smooth = new FrameGovernor(MIN_EFFECT_QUALITY);
    run(smooth, 690, SMOOTH);
    expect(smooth.missedWindows).toBe(0);
  });

  it('tolerates the odd late frame, and skips pauses, hidden tabs and seeks', () => {
    const governor = new FrameGovernor();
    expect(run(governor, 900, (index) => index % 5 === 0 ? LATE : SMOOTH)).toBe(0);
    expect(run(governor, 900, 2)).toBe(0);
    for (let index = 0; index < 900; index++) governor.observe(LATE, true);
    expect(governor.quality).toBe(1);
  });
});
