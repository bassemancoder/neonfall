import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatchHudState } from '../../store';
import { createReplayMenu } from './replayMenu';

afterEach(() => vi.unstubAllGlobals());

function harness(overrides: Partial<MatchHudState> = {}) {
  const state = { paused: false, finished: false, starting: false, gameError: null as string | null,
    replaySeekTick: null as number | null, ...overrides };
  const environment = { hidden: false };
  const effects = {
    state: () => state,
    hidden: () => environment.hidden,
    pause: vi.fn(() => { state.paused = true; }),
    resume: vi.fn(() => { state.paused = false; }),
    show: vi.fn(),
  };
  return { state, environment, effects, menu: createReplayMenu(effects) };
}

describe('read-only replay details menu', () => {
  it.each(['playing', 'paused', 'finished'] as const)('restores %s playback intent through the common close action', (entry) => {
    const current = harness({ paused: entry === 'paused', finished: entry === 'finished' });
    const write = vi.fn();
    const request = vi.fn();
    vi.stubGlobal('localStorage', { setItem: write });
    vi.stubGlobal('fetch', request);
    current.menu.open();
    expect(current.state.paused).toBe(true);
    expect(current.effects.show).toHaveBeenCalledExactlyOnceWith(true);
    current.menu.close();
    expect(current.state.paused).toBe(entry !== 'playing');
    expect(current.effects.resume).toHaveBeenCalledTimes(entry === 'playing' ? 1 : 0);
    expect(current.effects.show.mock.calls).toEqual([[true], [false]]);
    current.menu.close();
    expect(current.effects.show).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['hidden', 'blur', 'scrub', 'seek'] as const)('does not resume after %s cancellation', (reason) => {
    const current = harness(reason === 'seek' ? { replaySeekTick: 60 } : {});
    current.menu.open(reason === 'scrub');
    if (reason === 'hidden' || reason === 'blur') {
      current.environment.hidden = reason === 'hidden';
      current.menu.cancelResume();
      current.environment.hidden = false;
    }
    current.state.replaySeekTick = null;
    current.menu.close();
    expect(current.effects.resume).not.toHaveBeenCalled();
    expect(current.state.paused).toBe(true);
  });

  it.each([
    { finished: true }, { starting: true }, { gameError: 'unavailable' }, { replaySeekTick: 60 },
  ])('checks current playback eligibility again when closing: %j', (change) => {
    const current = harness();
    current.menu.open();
    Object.assign(current.state, change);
    current.menu.close();
    expect(current.effects.resume).not.toHaveBeenCalled();
    expect(current.state.paused).toBe(true);
  });

  it('does not resume when closed while hidden, even before the visibility callback', () => {
    const current = harness();
    current.menu.open();
    current.environment.hidden = true;
    current.menu.close();
    expect(current.effects.resume).not.toHaveBeenCalled();
  });

  it('captures intent once per opening and allows fresh playback after an earlier cancellation', () => {
    const current = harness();
    current.menu.open();
    current.menu.open();
    expect(current.effects.pause).toHaveBeenCalledOnce();
    current.menu.cancelResume();
    current.menu.close();
    expect(current.state.paused).toBe(true);
    current.menu.cancelResume();
    current.state.paused = false;
    current.menu.open();
    current.menu.close();
    expect(current.effects.resume).toHaveBeenCalledOnce();
  });

  it.each([{ starting: true }, { gameError: 'unavailable' }])('does not open an unavailable viewer: %j', (state) => {
    const current = harness(state);
    current.menu.open();
    current.menu.close();
    expect(current.effects.pause).not.toHaveBeenCalled();
    expect(current.effects.show).not.toHaveBeenCalled();
  });
});
