import { describe, expect, it } from 'vitest';
import { AutoRepeat } from './AutoRepeat';

/** Matches the slide-to-wall constant inside AutoRepeat. */
const SLIDE_TO_WALL = 32;

function repeatsOver(auto: AutoRepeat, ticks: number): number[] {
  return Array.from({ length: ticks }, () => auto.tick());
}

describe('AutoRepeat', () => {
  it('emits one immediate move on press', () => {
    const auto = new AutoRepeat({ dasTicks: 8, arrTicks: 2 });
    expect(auto.press(-1)).toBe(true);
    expect(auto.active).toBe(-1);
  });

  it('does not re-trigger while the same direction stays held', () => {
    const auto = new AutoRepeat({ dasTicks: 8, arrTicks: 2 });
    auto.press(1);
    expect(auto.press(1)).toBe(false);
  });

  it('restarts the charge when the direction reverses', () => {
    const auto = new AutoRepeat({ dasTicks: 4, arrTicks: 2 });
    auto.press(1);
    repeatsOver(auto, 3);
    expect(auto.press(-1)).toBe(true);
    expect(auto.active).toBe(-1);
    expect(repeatsOver(auto, 3)).toEqual([0, 0, 0]);
  });

  it('stays silent until DAS has charged', () => {
    const auto = new AutoRepeat({ dasTicks: 8, arrTicks: 2 });
    auto.press(1);
    expect(repeatsOver(auto, 7)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('emits the first repeat exactly when DAS completes', () => {
    const auto = new AutoRepeat({ dasTicks: 8, arrTicks: 2 });
    auto.press(1);
    repeatsOver(auto, 7);
    expect(auto.tick()).toBe(1);
  });

  it('then repeats at the ARR interval', () => {
    const auto = new AutoRepeat({ dasTicks: 4, arrTicks: 3 });
    auto.press(1);
    expect(repeatsOver(auto, 12)).toEqual([0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0]);
  });

  it.each([
    { credit: 0, first: 4 },
    { credit: 0.01, first: 5 },
    { credit: 0.99, first: 5 },
    { credit: 1, first: 5 },
    { credit: 3, first: 7 },
  ])('does not count $credit ticks from before the press toward DAS', ({ credit, first }) => {
    const auto = new AutoRepeat({ dasTicks: 4, arrTicks: 3 });
    auto.press(-1, credit);
    const moves = repeatsOver(auto, first + 3);
    expect(moves.indexOf(1) + 1).toBe(first);
    expect(moves.slice(first)).toEqual([0, 0, 1]);
  });

  it('applies the press credit to slide-to-wall and restarts it on reversal', () => {
    const auto = new AutoRepeat({ dasTicks: 3, arrTicks: 0 });
    auto.press(-1, 0.5);
    expect(repeatsOver(auto, 4)).toEqual([0, 0, 0, SLIDE_TO_WALL]);
    auto.press(1, 2);
    expect(auto.tick(3)).toBe(0);
    expect(auto.tick(2)).toBe(SLIDE_TO_WALL);
  });

  it('slides to the wall in one tick when ARR is zero', () => {
    const auto = new AutoRepeat({ dasTicks: 3, arrTicks: 0 });
    auto.press(-1);
    expect(repeatsOver(auto, 4)).toEqual([0, 0, SLIDE_TO_WALL, SLIDE_TO_WALL]);
  });

  it.each([
    { dasTicks: 4, arrTicks: 1 },
    { dasTicks: 8, arrTicks: 2 },
    { dasTicks: 12, arrTicks: 3 },
    { dasTicks: 5, arrTicks: 8 },
    { dasTicks: 24, arrTicks: 8 },
  ])('preserves repeat counts when batching ticks with DAS $dasTicks and ARR $arrTicks', (config) => {
    const single = new AutoRepeat(config);
    const batched = new AutoRepeat(config);
    single.press(-1);
    batched.press(-1);
    for (let batch = 0; batch < 20; batch++) {
      expect(batched.tick(3)).toBe(repeatsOver(single, 3).reduce((total, moves) => total + moves, 0));
    }
  });

  it('emits only one slide-to-wall burst per batch when ARR is zero', () => {
    const auto = new AutoRepeat({ dasTicks: 4, arrTicks: 0 });
    auto.press(-1);
    expect(auto.tick(3)).toBe(0);
    expect(auto.tick(3)).toBe(SLIDE_TO_WALL);
    expect(auto.tick(3)).toBe(SLIDE_TO_WALL);
  });

  it('does not advance the charge without elapsed ticks or while auto shift is disabled', () => {
    const auto = new AutoRepeat({ dasTicks: 4, arrTicks: 2, enabled: false });
    auto.press(1);
    expect(auto.tick(30)).toBe(0);
    auto.configure({ dasTicks: 4, arrTicks: 2, enabled: true });
    expect(auto.tick(3)).toBe(0);
    expect(auto.tick(0)).toBe(0);
    expect(auto.tick()).toBe(1);
    expect(auto.tick(0)).toBe(0);
    expect(auto.tick(2)).toBe(1);
  });

  it('stops on release', () => {
    const auto = new AutoRepeat({ dasTicks: 2, arrTicks: 1 });
    auto.press(1);
    repeatsOver(auto, 4);
    auto.release(1);
    expect(auto.active).toBe(0);
    expect(auto.tick()).toBe(0);
  });

  it('ignores release of a direction that is not held', () => {
    const auto = new AutoRepeat({ dasTicks: 2, arrTicks: 1 });
    auto.press(1);
    auto.release(-1);
    expect(auto.active).toBe(1);
  });

  it('produces identical output for identical tick sequences', () => {
    const config = { dasTicks: 6, arrTicks: 2 };
    const a = new AutoRepeat(config);
    const b = new AutoRepeat(config);
    a.press(1);
    b.press(1);
    expect(repeatsOver(a, 30)).toEqual(repeatsOver(b, 30));
  });
});
