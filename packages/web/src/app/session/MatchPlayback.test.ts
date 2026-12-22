import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchPlayback } from './MatchPlayback';

const playbacks = new Set<MatchPlayback>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
});
afterEach(() => {
  for (const playback of playbacks) playback.dispose();
  playbacks.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function harness(canPause = true, countdown = true) {
  const source = { canPause, pause: vi.fn(), resume: vi.fn() };
  const effects = {
    publish: vi.fn(), setInputEnabled: vi.fn(), releaseInput: vi.fn(),
    prepareCountdown: vi.fn<() => Promise<void> | null>(() => null),
    startCountdown: vi.fn(), cancelCountdown: vi.fn(), suspendMusic: vi.fn(),
  };
  const playback = new MatchPlayback(source, effects, { countdown });
  playbacks.add(playback);
  const advance = (seconds: number) => {
    vi.advanceTimersByTime(seconds * 1000);
    playback.advance();
  };
  const finishCount = () => { for (let step = 0; step < 31; step++) advance(0.1); };
  return { source, effects, playback, advance, finishCount };
}

describe('match playback lifetime', () => {
  it('starts and resumes a replay immediately while retaining hidden-tab pause and disposal', () => {
    const { playback, source, effects } = harness(true, false);
    effects.prepareCountdown.mockImplementation(() => new Promise(() => {}));
    playback.holdForStartup(false);
    expect(source.resume).not.toHaveBeenCalled();
    playback.snapshotReceived();
    expect(source.resume).toHaveBeenCalledOnce();
    expect(playback.isPaused).toBe(false);
    expect(effects.publish).toHaveBeenLastCalledWith({ starting: false, paused: false, resumeCountdown: null });
    playback.pause();
    playback.resume();
    expect(source.resume).toHaveBeenCalledTimes(2);
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(playback.isPaused).toBe(true);
    playback.resume();
    expect(source.resume).toHaveBeenCalledTimes(2);
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(playback.isPaused).toBe(true);
    playback.resume();
    expect(source.resume).toHaveBeenCalledTimes(3);
    expect(effects.prepareCountdown).not.toHaveBeenCalled();
    expect(effects.startCountdown).not.toHaveBeenCalled();
    playback.dispose();
    playback.resume();
    expect(source.resume).toHaveBeenCalledTimes(3);
  });

  it('waits for the opening snapshot before counting or accepting gameplay', () => {
    const h = harness();
    h.playback.holdForStartup(false);
    h.finishCount();
    expect(h.playback.isPaused).toBe(true);
    expect(h.source.pause).toHaveBeenCalledOnce();
    expect(h.effects.publish).toHaveBeenLastCalledWith({ starting: true });
    expect(h.effects.startCountdown).not.toHaveBeenCalled();
    expect(h.source.resume).not.toHaveBeenCalled();
    h.playback.snapshotReceived();
    expect(h.effects.publish).toHaveBeenLastCalledWith({ starting: false, resumeCountdown: 3 });
    expect(h.effects.startCountdown).toHaveBeenCalledExactlyOnceWith(performance.now(), 3);
    h.finishCount();
    expect(h.playback.isPaused).toBe(false);
    expect(h.source.resume).toHaveBeenCalledOnce();
    expect(h.effects.startCountdown).toHaveBeenCalledOnce();
  });

  it('keeps a hidden opening match paused until the player resumes it', () => {
    const h = harness();
    Object.assign(document, { hidden: true });
    h.playback.holdForStartup(true);
    expect(h.effects.publish).toHaveBeenLastCalledWith({ starting: false, paused: true });
    expect(h.effects.startCountdown).not.toHaveBeenCalled();
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(h.source.resume).not.toHaveBeenCalled();
    h.playback.resume();
    h.finishCount();
    expect(h.source.resume).toHaveBeenCalledOnce();
  });

  it('cancels a count back to the pause menu without replacing the playback object', () => {
    const h = harness();
    h.playback.pause();
    h.playback.resume();
    h.advance(0.1);
    h.playback.pause();
    h.finishCount();
    expect(h.effects.publish).toHaveBeenLastCalledWith({ starting: false, paused: true, resumeCountdown: null });
    expect(h.effects.cancelCountdown).toHaveBeenCalledTimes(2);
    expect(h.source.resume).not.toHaveBeenCalled();
    expect(h.source.pause).toHaveBeenCalledOnce();
    h.playback.resume();
    h.finishCount();
    expect(h.source.resume).toHaveBeenCalledOnce();
  });

  it('failure cancels startup and prevents a late opening snapshot from resuming play', () => {
    const h = harness();
    h.playback.holdForStartup(false);
    h.playback.fail();
    h.playback.snapshotReceived();
    h.finishCount();
    expect(h.playback.isPaused).toBe(true);
    expect(h.effects.setInputEnabled).toHaveBeenLastCalledWith(false);
    expect(h.source.resume).not.toHaveBeenCalled();
    expect(h.effects.startCountdown).not.toHaveBeenCalled();
  });

  it('starts the display and scheduled beeps together after audio preparation', async () => {
    const h = harness();
    let ready!: () => void;
    h.effects.prepareCountdown.mockReturnValueOnce(new Promise<void>((resolve) => { ready = resolve; }));
    h.playback.holdForStartup(true);
    expect(h.effects.publish).toHaveBeenLastCalledWith({ starting: true });
    h.advance(0.2);
    expect(h.source.resume).not.toHaveBeenCalled();
    expect(h.effects.startCountdown).not.toHaveBeenCalled();

    ready();
    await Promise.resolve();
    expect(h.effects.publish).toHaveBeenLastCalledWith({ starting: false, resumeCountdown: 3 });
    expect(h.effects.startCountdown).toHaveBeenCalledExactlyOnceWith(200, 3);
    h.advance(2.99);
    expect(h.source.resume).not.toHaveBeenCalled();
    h.advance(0.02);
    expect(h.source.resume).toHaveBeenCalledOnce();
  });

  it('updates the numbers and starts play on their deadlines without render frames', () => {
    const h = harness();
    h.playback.holdForStartup(true);
    for (const showing of [2, 1]) {
      vi.advanceTimersByTime(1000);
      expect(h.effects.publish).toHaveBeenLastCalledWith({ resumeCountdown: showing });
      expect(h.source.resume).not.toHaveBeenCalled();
    }
    vi.advanceTimersByTime(1000);
    expect(h.effects.publish).toHaveBeenLastCalledWith({ paused: false, resumeCountdown: null });
    expect(h.source.resume).toHaveBeenCalledOnce();
    expect(h.effects.startCountdown).toHaveBeenCalledExactlyOnceWith(0, 3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['pause', 'hide', 'fail', 'dispose'] as const)('ignores pending audio preparation after %s', async (action) => {
    const h = harness();
    let ready!: () => void;
    h.effects.prepareCountdown.mockReturnValueOnce(new Promise<void>((resolve) => { ready = resolve; }));
    h.playback.holdForStartup(true);
    if (action === 'hide') {
      Object.assign(document, { hidden: true });
      document.dispatchEvent(new Event('visibilitychange'));
    } else {
      h.playback[action]();
    }
    ready();
    await Promise.resolve();
    h.finishCount();
    expect(h.effects.startCountdown).not.toHaveBeenCalled();
    expect(h.source.resume).not.toHaveBeenCalled();
    expect(h.effects.cancelCountdown).toHaveBeenCalledOnce();
  });

  it('does not block countdown or duplicate preparation if audio readiness fails', async () => {
    const h = harness();
    h.effects.prepareCountdown.mockRejectedValueOnce(new Error('Audio unavailable'));
    h.playback.pause();
    h.playback.resume();
    h.playback.resume();
    expect(h.effects.prepareCountdown).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(h.effects.startCountdown).toHaveBeenCalledOnce();
    h.finishCount();
    expect(h.source.resume).toHaveBeenCalledOnce();
  });

  it.each([true, false])('handles backgrounding without pausing server play (local=%s)', (canPause) => {
    const h = harness(canPause);
    window.dispatchEvent(new Event('blur'));
    expect(h.effects.releaseInput).toHaveBeenCalledOnce();
    expect(h.effects.suspendMusic).toHaveBeenLastCalledWith(true);
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(h.source.pause).toHaveBeenCalledTimes(canPause ? 1 : 0);
    expect(h.playback.isPaused).toBe(canPause);
    if (!canPause) {
      Object.assign(document, { hidden: false });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(h.effects.suspendMusic).toHaveBeenLastCalledWith(false);
    }
  });

  it('disposes listeners and pending counts without affecting the next playback', () => {
    const old = harness();
    old.playback.holdForStartup(true);
    const remove = vi.spyOn(window, 'removeEventListener');
    old.playback.dispose();
    old.playback.dispose();
    const calls = old.effects.publish.mock.calls.length;
    const next = harness();
    old.advance(4);
    old.playback.snapshotReceived();
    old.playback.resume();
    old.playback.pause();
    window.dispatchEvent(new Event('blur'));
    expect(remove).toHaveBeenCalledTimes(3);
    expect(old.effects.releaseInput).not.toHaveBeenCalled();
    expect(next.effects.releaseInput).toHaveBeenCalledOnce();
    expect(old.effects.publish).toHaveBeenCalledTimes(calls);
    expect(old.source.resume).not.toHaveBeenCalled();
    expect(next.playback.isPaused).toBe(false);
  });
});
