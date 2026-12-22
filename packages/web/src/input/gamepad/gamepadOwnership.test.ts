import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InputAction } from '@neonfall/core/engine/actions';
import { GamepadInput } from './GamepadInput';
import { KeyboardRouter } from '../keyboard/KeyboardRouter';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '../settings';
import type { PadSnapshot } from './gamepad';
import { DEFAULT_PAD_LAYOUT } from './padBindings';
import { withKey } from '../bindings';

afterEach(() => vi.unstubAllGlobals());

function pad(buttons: number[] = [], axes = [0, 0, 0, 0], index = 0): PadSnapshot {
  return {
    index, mapping: 'standard', axes,
    buttons: Array.from({ length: 17 }, (_, button) => ({ pressed: buttons.includes(button) })),
  };
}

function harness(players = 1, settings: Partial<InputSettings> = {}) {
  const emitted: { playerId: string; action: InputAction }[] = [];
  const router = new KeyboardRouter({
    players: Array.from({ length: players }, (_, seat) => ({ playerId: `p${seat + 1}`, seat })),
    settings: { ...DEFAULT_INPUT_SETTINGS, dasTicks: 3, arrTicks: 1, ...settings },
    emit: (playerId, action) => emitted.push({ playerId, action }),
    control: () => {},
  });
  const input = new GamepadInput();
  input.subscribe({
    priority: 0,
    filter: (pads, codes) => router.filterGamepadCodes(pads, codes),
    press: code => { router.press(code); },
    release: code => { router.release(code); },
    cancel: () => router.releaseAll(),
  });
  let time = 0;
  return {
    input, router, emitted,
    sample: (pads: readonly (PadSnapshot | null)[]) => input.poll(pads, time += 16),
    tick: (count = 5) => { for (let tick = 0; tick < count; tick++) router.tick(); },
    actions: (playerId = 'p1') => emitted.filter(event => event.playerId === playerId).map(event => event.action),
  };
}

describe('per-piece D-pad ownership through the input pipeline', () => {
  it('stops repeat on D-pad release with a neutral stick', () => {
    const h = harness();
    h.sample([pad()]);
    h.sample([pad([15])]);
    h.tick();
    h.sample([pad()]);
    h.emitted.length = 0;
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('does not fall back to a held drifting stick after D-pad release', () => {
    const h = harness();
    h.sample([pad()]);
    h.sample([pad([], [0.7, 0, 0, 0])]);
    h.sample([pad([15], [0.7, 0, 0, 0])]);
    h.tick();
    h.sample([pad([], [0.7, 0, 0, 0])]);
    h.emitted.length = 0;
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('gives a simultaneous D-pad press priority over an opposing stick', () => {
    const h = harness();
    h.sample([pad()]);
    h.sample([pad([15], [-0.8, 0, 0, 0])]);
    expect(h.actions()).toEqual(['moveRight']);
    h.sample([pad([], [-0.8, 0, 0, 0])]);
    h.emitted.length = 0;
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('clears stick soft drop when D-pad steering takes ownership', () => {
    const h = harness();
    h.sample([pad()]);
    h.sample([pad([], [0, 0.8, 0, 0])]);
    expect(h.actions()).toEqual(['softDropStart']);
    h.emitted.length = 0;
    h.sample([pad([15], [0, 0.8, 0, 0])]);
    expect(h.actions()).toEqual(['softDropStop', 'moveRight']);
  });

  it('ignores re-centered and newly moved sticks for the remainder of a D-pad-owned piece', () => {
    const h = harness();
    h.sample([pad([15])]);
    h.sample([pad()]);
    h.emitted.length = 0;
    for (const axes of [[0.8, 0], [0, 0.8], [-0.8, 0], [0, 0]]) {
      h.sample([pad([], axes)]);
      h.tick();
    }
    expect(h.actions()).toEqual([]);
    h.sample([pad([0, 4])]);
    expect(h.actions()).toEqual(['rotateCw', 'hold']);
  });

  it('re-arms the next piece only after neutral then fresh stick input', () => {
    const h = harness();
    h.sample([pad([15], [0.8, 0])]);
    h.sample([pad([], [0.8, 0])]);
    h.router.beginPiece('p1');
    h.emitted.length = 0;
    for (const value of [0.8, 0.49, 0.8]) {
      h.sample([pad([], [value, 0])]);
      h.tick();
    }
    expect(h.actions()).toEqual([]);
    h.sample([pad()]);
    h.sample([pad([], [0.8, 0])]);
    expect(h.actions()).toEqual(['moveRight']);
  });

  it('releases a held stick at spawn before the next repeat tick', () => {
    const h = harness();
    h.sample([pad()]);
    h.sample([pad([], [0.8, 0])]);
    h.tick();
    h.router.beginPiece('p1');
    h.sample([pad([], [0.8, 0])]);
    h.emitted.length = 0;
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('preserves D-pad repeat and soft drop when held across spawn', () => {
    const h = harness();
    h.sample([pad([15, 13], [-0.8, 0.8])]);
    h.tick();
    h.router.beginPiece('p1');
    h.sample([pad([15, 13], [-0.8, 0.8])]);
    h.emitted.length = 0;
    h.router.reassertSoftDrop('p1');
    h.tick(2);
    expect(h.actions()).toEqual(['softDropStart', 'moveRight', 'moveRight']);
    h.sample([pad([], [-0.8, 0.8])]);
    expect(h.actions().at(-1)).toBe('softDropStop');
    h.emitted.length = 0;
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('resets only the spawning player and respects controller assignments', () => {
    const h = harness(2, { padForSeat: [1, 0] });
    h.sample([pad([15], [0.8, 0], 0), pad([14], [-0.8, 0], 1)]);
    h.sample([pad([], [0.8, 0], 0), pad([], [-0.8, 0], 1)]);
    h.emitted.length = 0;
    h.router.beginPiece('opponent');
    h.router.beginPiece('p1');
    h.sample([pad([], [0, 0], 0), pad([], [0, 0], 1)]);
    h.sample([pad([], [0.8, 0], 0), pad([], [0.8, 0], 1)]);
    expect(h.actions('p1')).toEqual(['moveRight']);
    expect(h.actions('p2')).toEqual([]);
  });

  it('keeps stick menu navigation available without losing gameplay ownership', () => {
    const h = harness();
    h.sample([pad([15])]);
    h.sample([pad()]);
    const menu: string[] = [];
    const close = h.input.subscribe({ priority: 10, repeat: true, press: code => menu.push(code) });
    h.sample([pad([], [0.8, 0])]);
    expect(menu).toEqual(['Pad0:menuRight']);
    close();
    h.sample([pad()]);
    h.emitted.length = 0;
    h.sample([pad([], [0.8, 0])]);
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('lets binding capture see raw stick input even after D-pad gameplay use', () => {
    const h = harness();
    h.sample([pad([15])]);
    h.sample([pad()]);
    const captured: string[] = [];
    h.input.subscribe({ priority: 30, press: code => captured.push(code) });
    h.sample([pad([], [-0.8, 0])]);
    expect(captured).toEqual(['Pad0:left']);
  });

  it('does not treat pause/resume or disconnect as a new piece', () => {
    const h = harness();
    h.sample([pad([15])]);
    h.sample([pad()]);
    h.input.reset();
    h.sample([]);
    h.sample([pad()]);
    h.emitted.length = 0;
    h.sample([pad([], [0.8, 0])]);
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('requires neutral after an analog controller reconnects', () => {
    const h = harness();
    h.sample([pad()]);
    h.sample([pad([], [0.8, 0])]);
    h.sample([]);
    h.emitted.length = 0;
    h.sample([pad([], [0.8, 0])]);
    h.tick();
    expect(h.actions()).toEqual([]);
    h.sample([pad()]);
    h.sample([pad([], [0.8, 0])]);
    expect(h.actions()).toEqual(['moveRight']);
  });

  it('clears held inputs and re-arms when a player is assigned another controller', () => {
    const h = harness();
    h.sample([pad()]);
    h.sample([pad([], [0.8, 0])]);
    h.router.configure({ ...DEFAULT_INPUT_SETTINGS, padForSeat: [1, 0] });
    h.sample([pad([], [0.8, 0], 0), pad([], [0.8, 0], 1)]);
    h.emitted.length = 0;
    h.tick();
    expect(h.actions()).toEqual([]);
    h.sample([pad([], [0.8, 0], 0), pad([], [0, 0], 1)]);
    h.sample([pad([], [0.8, 0], 0), pad([], [0.8, 0], 1)]);
    expect(h.actions()).toEqual(['moveRight']);
  });

  it('uses movement bindings to distinguish D-pad steering from rebound actions', () => {
    const layout = withKey(DEFAULT_PAD_LAYOUT, 'rotateCw', 'B15');
    const h = harness(1, { padBindings: [layout] });
    h.sample([pad()]);
    h.sample([pad([15], [0.8, 0])]);
    expect(h.actions()).toEqual(['rotateCw', 'moveRight']);
  });

  it('does not cancel a keyboard direction when suppressing the stick', () => {
    const h = harness();
    h.router.press('ArrowRight');
    h.sample([pad([15], [0.8, 0])]);
    h.sample([pad([], [0.8, 0])]);
    h.emitted.length = 0;
    h.tick();
    expect(h.actions().length).toBeGreaterThan(0);
    expect(h.actions().every(action => action === 'moveRight')).toBe(true);
    h.router.release('ArrowRight');
    h.emitted.length = 0;
    h.tick();
    expect(h.actions()).toEqual([]);
  });

  it('can sample an actual release before generating the next repeat', () => {
    const h = harness();
    let current = [pad([15])];
    vi.stubGlobal('navigator', { getGamepads: () => current });
    vi.stubGlobal('document', { hidden: false });
    h.input.pollCurrent(0);
    h.tick();
    current = [pad([], [0.8, 0])];
    h.emitted.length = 0;
    h.input.pollCurrent(100);
    h.tick();
    expect(h.actions()).toEqual([]);
    h.input.suspend();
    current = [pad([15])];
    h.input.pollCurrent(200);
    h.input.resume();
    h.input.pollCurrent(300);
    h.tick();
    expect(h.actions()).toEqual([]);
  });
});
