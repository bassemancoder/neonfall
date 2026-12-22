import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMatch, localMatchConfig } from '@neonfall/core/game';
import { TICK_MS } from '@neonfall/core/host';
import { MatchInput } from './MatchInput';
import { gamepadInput } from './gamepad/GamepadInput';
import { DEFAULT_INPUT_SETTINGS } from './settings';

const inputs = new Set<MatchInput>();
let clock = 0;
beforeEach(() => {
  clock = 0;
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('navigator', { getGamepads: () => [] });
  vi.stubGlobal('performance', { now: () => clock });
});
afterEach(() => {
  for (const input of inputs) input.dispose();
  inputs.clear();
  vi.unstubAllGlobals();
});

function harness(playerCount = 1, versus = false, canPause = true, teamWar = false) {
  const config = localMatchConfig({
    gameMode: 'marathon', matchMode: teamWar ? 'teamWar' : versus ? 'versus' : 'coop', playerCount, seed: 7,
    ...(teamWar ? { playerOrder: [2, 3, 0, 1] } : versus ? { playerOrder: [1, 0] } : {}),
  });
  const canvas: EventTarget = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }),
    hasPointerCapture: () => false,
  });
  const send = vi.fn();
  const canPlay = vi.fn(() => true);
  const onControl = vi.fn();
  const onIdentifying = vi.fn();
  const input = new MatchInput({
    canvas: canvas as HTMLCanvasElement, config, settings: DEFAULT_INPUT_SETTINGS,
    snapshotIntervalMs: TICK_MS * (canPause ? 1 : 3),
    canPause, canPlay, send, onControl, onIdentifying,
  });
  inputs.add(input);
  const key = (code: string, type = 'keydown') =>
    window.dispatchEvent(Object.assign(new Event(type), { code, repeat: false }));
  return { input, config, send, canPlay, onControl, onIdentifying, key };
}

describe('match input ownership', () => {
  it('counts only the scoring team controls after a Team War reassignment', () => {
    const { input } = harness(4, false, true, true);
    input.emit('hardDrop', 'p1', 'touch');
    input.emit('moveLeft', 'p2', 'gamepad');
    input.emit('hardDrop', 'p2', 'gamepad');
    for (let index = 0; index < 5; index++) input.emit('moveLeft', 'p3', 'keyboard');
    expect(input.controlTypeFor('p1')).toBe('touch');
    expect(input.controlTypeFor('p1', true)).toBe('gamepad');
    expect(input.controlTypeFor('p2', true)).toBe('gamepad');
    expect(input.controlTypeFor('p3', true)).toBe('keyboard');
    expect(input.controlType).toBe('keyboard');
  });

  it.each([
    { interval: 1, code: 'ArrowLeft', action: 'moveLeft' },
    { interval: 1, code: 'ArrowRight', action: 'moveRight' },
    { interval: 3, code: 'ArrowLeft', action: 'moveLeft' },
    { interval: 3, code: 'ArrowRight', action: 'moveRight' },
  ])('repeats $code in simulation ticks with snapshots every $interval ticks', ({ interval, code, action }) => {
    const { input, config, send, key } = harness(1, false, interval === 1);
    const snapshot = createMatch(config).snapshot();
    const { dasTicks, arrTicks } = DEFAULT_INPUT_SETTINGS;
    input.receive(snapshot, []);
    key(code);
    expect(send).toHaveBeenCalledExactlyOnceWith('p1', action, 'keyboard');
    for (let tick = interval; tick <= dasTicks + arrTicks * 2; tick += interval) {
      input.receive({ ...snapshot, tick }, []);
      const repeats = tick < dasTicks ? 0 : 1 + Math.floor((tick - dasTicks) / arrTicks);
      expect(send).toHaveBeenCalledTimes(1 + repeats);
      expect(send).toHaveBeenLastCalledWith('p1', action, 'keyboard');
    }
    key(code, 'keyup');
    send.mockClear();
    input.receive({ ...snapshot, tick: dasTicks + arrTicks * 3 }, []);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { interval: 1, offset: 0, first: 9 },
    { interval: 1, offset: 4, first: 10 },
    { interval: 3, offset: 0, first: 9 },
    { interval: 3, offset: 10, first: 12 },
    { interval: 3, offset: 40, first: 12 },
  ])('never auto-shifts before the delay is held ($offset ms into a $interval-tick snapshot)', ({ interval, offset, first }) => {
    const { input, config, send, key } = harness(1, false, interval === 1);
    const snapshot = createMatch(config).snapshot();
    const { dasTicks } = DEFAULT_INPUT_SETTINGS;
    input.receive(snapshot, []);
    clock = offset;
    key('ArrowLeft');
    let fired: number | null = null;
    for (let tick = interval; fired === null && tick <= dasTicks + interval * 2; tick += interval) {
      clock = tick * TICK_MS;
      input.receive({ ...snapshot, tick }, []);
      if (send.mock.calls.length > 1) fired = tick;
    }
    expect(fired).toBe(first);
    expect(first * TICK_MS - offset).toBeGreaterThanOrEqual(dasTicks * TICK_MS);
  });

  it('keeps the press credit measured from the last snapshot that advanced the tick', () => {
    const { input, config, send, key } = harness();
    const snapshot = createMatch(config).snapshot();
    const { dasTicks } = DEFAULT_INPUT_SETTINGS;
    input.receive(snapshot, []);
    clock = 10;
    input.receive(snapshot, []);
    input.receive({ ...snapshot, tick: -1 }, []);
    key('ArrowLeft');
    for (let tick = 1; tick <= dasTicks; tick++) {
      clock = tick * TICK_MS;
      input.receive({ ...snapshot, tick }, []);
    }
    expect(send).toHaveBeenCalledTimes(1);
    clock = (dasTicks + 1) * TICK_MS;
    input.receive({ ...snapshot, tick: dasTicks + 1 }, []);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not charge a controller press with the snapshot that revealed it', () => {
    const { input, config, send } = harness(1, false, false);
    const snapshot = createMatch(config).snapshot();
    input.configure({ ...DEFAULT_INPUT_SETTINGS, dasTicks: 6, arrTicks: 3 });
    const pad = (buttons: number[]) => ({
      index: 0, mapping: 'standard', axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, (_, button) => ({ pressed: buttons.includes(button) })),
    });
    let current = [pad([])];
    vi.stubGlobal('navigator', { getGamepads: () => current });
    input.receive(snapshot, []);
    current = [pad([15])];
    input.receive({ ...snapshot, tick: 3 }, []);
    expect(send).toHaveBeenCalledExactlyOnceWith('p1', 'moveRight', 'gamepad');
    input.receive({ ...snapshot, tick: 6 }, []);
    expect(send).toHaveBeenCalledTimes(1);
    input.receive({ ...snapshot, tick: 9 }, []);
    expect(send).toHaveBeenCalledTimes(2);
    current = [pad([])];
    input.receive({ ...snapshot, tick: 12 }, []);
  });

  it('does not charge repeats on the first, duplicate or older snapshots', () => {
    const { input, config, send, key } = harness(1, false, false);
    const snapshot = createMatch(config).snapshot();
    input.configure({ ...DEFAULT_INPUT_SETTINGS, dasTicks: 12, arrTicks: 3 });
    key('ArrowLeft');
    for (const tick of [1000, 1000, 999, 1000, 1003, 1006, 1009, 1009, 1006, 1009]) {
      input.receive({ ...snapshot, tick }, []);
      expect(send).toHaveBeenCalledTimes(1);
    }
    input.receive({ ...snapshot, tick: 1012 }, []);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('bounds a snapshot gap to one normal repeat interval without carrying a backlog', () => {
    const { input, config, send, key } = harness(1, false, false);
    const snapshot = createMatch(config).snapshot();
    input.configure({ ...DEFAULT_INPUT_SETTINGS, dasTicks: 4, arrTicks: 1 });
    input.receive(snapshot, []);
    key('ArrowRight');
    input.receive({ ...snapshot, tick: 3 }, []);
    expect(send).toHaveBeenCalledTimes(1);
    input.receive({ ...snapshot, tick: 600 }, []);
    expect(send).toHaveBeenCalledTimes(4);
    input.receive({ ...snapshot, tick: 603 }, []);
    expect(send).toHaveBeenCalledTimes(7);
    expect(send.mock.calls.every((call) => call.join() === ['p1', 'moveRight', 'keyboard'].join())).toBe(true);
  });

  it('does not charge repeats while gameplay is gated', () => {
    const { input, config, send, key, canPlay } = harness(1, false, false);
    const snapshot = createMatch(config).snapshot();
    input.configure({ ...DEFAULT_INPUT_SETTINGS, dasTicks: 12, arrTicks: 3 });
    input.receive(snapshot, []);
    key('ArrowLeft');
    canPlay.mockReturnValue(false);
    for (let tick = 3; tick <= 60; tick += 3) input.receive({ ...snapshot, tick }, []);
    expect(send).toHaveBeenCalledTimes(1);
    canPlay.mockReturnValue(true);
    for (const tick of [63, 66, 69]) input.receive({ ...snapshot, tick }, []);
    expect(send).toHaveBeenCalledTimes(1);
    input.receive({ ...snapshot, tick: 72 }, []);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('resets the repeat baseline and held keys through an online menu', () => {
    const { input, config, send, key } = harness(1, false, false);
    const snapshot = createMatch(config).snapshot();
    input.configure({ ...DEFAULT_INPUT_SETTINGS, dasTicks: 12, arrTicks: 3 });
    input.receive(snapshot, []);
    key('ArrowLeft');
    for (const tick of [3, 6, 9]) input.receive({ ...snapshot, tick }, []);
    input.setEnabled(false);
    send.mockClear();
    input.receive({ ...snapshot, tick: 600 }, []);
    input.setEnabled(true);
    input.receive({ ...snapshot, tick: 900 }, []);
    expect(send).not.toHaveBeenCalled();
    key('ArrowLeft');
    for (const tick of [903, 906, 909]) input.receive({ ...snapshot, tick }, []);
    expect(send).toHaveBeenCalledExactlyOnceWith('p1', 'moveLeft', 'keyboard');
    input.receive({ ...snapshot, tick: 912 }, []);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps keyboard repeat charged across a hard drop and stops it on blur', () => {
    const { input, config, send, key } = harness(1, false, false);
    const match = createMatch(config);
    const snapshot = match.snapshot();
    input.receive(snapshot, []);
    key('ArrowRight');
    for (const tick of [3, 6, 9, 12]) input.receive({ ...snapshot, tick }, []);
    expect(send).toHaveBeenCalledTimes(2);
    key('Space');
    expect(send).toHaveBeenLastCalledWith('p1', 'hardDrop', 'keyboard');
    match.enqueue('p1', ['hardDrop']);
    const dropped = match.advance();
    expect(dropped.events.flatMap((entry) => entry.events).some((event) => event.kind === 'spawn')).toBe(true);
    send.mockClear();
    input.receive({ ...dropped.snapshot, tick: 15 }, dropped.events);
    expect(send).toHaveBeenCalledExactlyOnceWith('p1', 'moveRight', 'keyboard');
    window.dispatchEvent(new Event('blur'));
    send.mockClear();
    for (const tick of [18, 21, 24, 27]) input.receive({ ...dropped.snapshot, tick }, []);
    expect(send).not.toHaveBeenCalled();
  });

  it('retains the single slide-to-wall bound with batched snapshots', () => {
    const { input, config, send, key } = harness(1, false, false);
    const snapshot = createMatch(config).snapshot();
    input.configure({ ...DEFAULT_INPUT_SETTINGS, dasTicks: 6, arrTicks: 0 });
    input.receive(snapshot, []);
    key('ArrowLeft');
    input.receive({ ...snapshot, tick: 3 }, []);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
    input.receive({ ...snapshot, tick: 6 }, []);
    expect(send).toHaveBeenCalledTimes(32);
    send.mockClear();
    input.receive({ ...snapshot, tick: 9 }, []);
    expect(send).toHaveBeenCalledTimes(32);
  });

  it.each([false, true])('keeps per-seat controls separate without changing aggregate attribution (versus=%s)', (versus) => {
    const { input } = harness(2, versus);
    input.emit('hardDrop', 'p1', 'gamepad');
    for (let count = 0; count < 5; count++) input.emit('rotateCw', 'p2', 'keyboard');
    expect(input.controlType).toBe('keyboard');
    expect(input.controlTypeFor('p1')).toBe('gamepad');
    expect(input.controlTypeFor('p2')).toBe('keyboard');
    expect(input.controlTypeFor('p3')).toBe('unknown');
    input.emit('softDropStop', 'p1', 'touch');
    input.setEnabled(false);
    for (let count = 0; count < 5; count++) input.emit('hardDrop', 'p1', 'touch');
    expect(input.controlTypeFor('p1')).toBe('gamepad');
    input.dispose();
    expect(harness(2, versus).input.controlTypeFor('p1')).toBe('unknown');
  });

  it('routes each local seat and records only input accepted during play', () => {
    const h = harness(2);
    h.key('ArrowLeft');
    h.key('KeyA');
    expect(h.send.mock.calls).toEqual([
      ['p1', 'moveLeft', 'keyboard'], ['p2', 'moveLeft', 'keyboard'],
    ]);
    h.canPlay.mockReturnValue(false);
    h.input.emit('hardDrop', 'p1', 'touch');
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.input.controlType).toBe('keyboard');
    h.key('Escape');
    expect(h.onControl).toHaveBeenCalledWith('pause');
  });

  it('treats the system Back button as the pause control until input is disabled', () => {
    const h = harness();
    expect(gamepadInput.systemBack()).toBe(true);
    expect(h.onControl).toHaveBeenCalledWith('pause');
    h.input.setEnabled(false);
    expect(gamepadInput.systemBack()).toBe(false);
    h.input.dispose();
  });

  it('releases identification and held input when a menu disables input', () => {
    const h = harness();
    h.key('Slash');
    h.key('ArrowLeft');
    expect(h.input.identifyingPlayers).toEqual(['p1']);
    h.input.setEnabled(false);
    expect(h.input.identifyingPlayers).toEqual([]);
    expect(h.onIdentifying).toHaveBeenLastCalledWith([]);
    h.send.mockClear();
    h.key('ArrowRight');
    h.input.receive(createMatch(h.config).snapshot(), []);
    expect(h.send).not.toHaveBeenCalled();
    h.input.setEnabled(true);
    h.key('ArrowRight');
    expect(h.send).toHaveBeenCalledExactlyOnceWith('p1', 'moveRight', 'keyboard');
  });

  it('releases controls when focus is lost without replacing the match input', () => {
    const h = harness();
    h.key('Slash');
    h.key('ArrowDown');
    h.input.releaseAll();
    expect(h.input.identifyingPlayers).toEqual([]);
    expect(h.send).toHaveBeenLastCalledWith('p1', 'softDropStop', 'keyboard');
    h.send.mockClear();
    h.input.receive(createMatch(h.config).snapshot(), []);
    expect(h.send).not.toHaveBeenCalled();
    h.key('ArrowDown');
    expect(h.send).toHaveBeenCalledWith('p1', 'softDropStart', 'keyboard');
  });

  it('creates fresh seat and gesture state after disposal, with no old callbacks', () => {
    const old = harness();
    old.key('Slash');
    old.key('ArrowLeft');
    old.input.dispose();
    old.input.dispose();
    const next = harness();
    expect(next.input.touchControls).not.toBe(old.input.touchControls);
    expect(next.input.identifyingPlayers).toEqual([]);
    expect(next.input.controlType).toBe('unknown');
    old.send.mockClear();
    old.onIdentifying.mockClear();
    old.input.setEnabled(true);
    old.input.emit('hardDrop');
    old.input.receive(createMatch(old.config).snapshot(), []);
    next.key('ArrowRight');
    expect(old.send).not.toHaveBeenCalled();
    expect(old.onIdentifying).not.toHaveBeenCalled();
    expect(next.send).toHaveBeenCalledExactlyOnceWith('p1', 'moveRight', 'keyboard');
  });
});
