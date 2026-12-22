import { describe, expect, it } from 'vitest';
import { COUNTDOWN_SECONDS, ResumeCountdown } from './resumeCountdown';

/** Runs the count in even frames, collecting every number it puts on screen. */
function run(countdown: ResumeCountdown, frame: number, frames: number) {
  const shown: number[] = [];
  let finished = false;

  for (let i = 0; i < frames && !finished; i++) {
    const step = countdown.advance(frame);
    if (step.turned) shown.push(step.showing as number);
    finished = step.finished;
  }

  return { shown, finished };
}

describe('the count before play begins', () => {
  it('opens on three', () => {
    const countdown = new ResumeCountdown();
    expect(countdown.start()).toBe(COUNTDOWN_SECONDS);
    expect(countdown.value).toBe(3);
    expect(countdown.active).toBe(true);
  });

  it('counts three, two, one and then finishes', () => {
    const countdown = new ResumeCountdown();
    countdown.start();

    // Sixty frames a second, and a little past three seconds to catch the finish.
    const { shown, finished } = run(countdown, 1 / 60, 200);

    expect(shown).toEqual([2, 1]);
    expect(finished).toBe(true);
    expect(countdown.active).toBe(false);
  });

  it('finishes in three seconds even at four frames per second', () => {
    const countdown = new ResumeCountdown();
    countdown.start();

    const { shown, finished } = run(countdown, 0.25, 12);

    expect(shown).toEqual([2, 1]);
    expect(finished).toBe(true);
    expect(countdown.active).toBe(false);
  });

  it('turns each number exactly once across uneven frames', () => {
    const countdown = new ResumeCountdown();
    countdown.start();

    const { shown, finished } = run(countdown, 0.4, 8);

    expect(shown).toEqual([2, 1]);
    expect(finished).toBe(true);
  });

  it('finishes on the first frame after the elapsed countdown duration', () => {
    const countdown = new ResumeCountdown();
    countdown.start();

    const step = countdown.advance(10);

    expect(step).toEqual({ showing: null, turned: false, finished: true });
    expect(countdown.value).toBeNull();
    expect(countdown.active).toBe(false);
  });

  it('reports finishing on one frame only', () => {
    const countdown = new ResumeCountdown();
    countdown.start();
    run(countdown, 1 / 60, 200);

    // Frames keep arriving after play begins; none of them may start it again.
    expect(countdown.advance(1 / 60)).toEqual({ showing: null, turned: false, finished: false });
  });

  it('does nothing at all until it is started', () => {
    const countdown = new ResumeCountdown();

    expect(countdown.active).toBe(false);
    expect(countdown.advance(1)).toEqual({ showing: null, turned: false, finished: false });
  });

  it('goes quiet when cancelled', () => {
    const countdown = new ResumeCountdown();
    countdown.start();
    countdown.advance(1 / 60);
    countdown.cancel();

    expect(countdown.active).toBe(false);
    expect(countdown.value).toBeNull();
    expect(countdown.advance(1).finished).toBe(false);
  });

  it('starts again from the top after being cancelled', () => {
    const countdown = new ResumeCountdown();
    countdown.start();
    run(countdown, 1 / 60, 100);
    countdown.cancel();

    expect(countdown.start()).toBe(3);
    expect(run(countdown, 1 / 60, 200).shown).toEqual([2, 1]);
  });

  it('still shows a number when asked for a very short count', () => {
    const countdown = new ResumeCountdown();
    // Guards the display: ceil(0.4) is 1, but a zero would leave nothing on screen.
    expect(countdown.start(0.4)).toBe(1);
  });
});
