import { describe, expect, it } from 'vitest';
import { PAD_BUTTON, padCodes, padTransitions, type PadSnapshot } from './gamepad';

/** Mirrors the Xbox pad the probe reported: 17 buttons, 4 axes, standard mapping. */
function pad(options: { buttons?: number[]; axes?: number[]; index?: number } = {}): PadSnapshot {
  const pressed = new Set(options.buttons ?? []);
  return {
    index: options.index ?? 0,
    mapping: 'standard',
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.has(i) })),
    axes: options.axes ?? [0, 0, 0, 0],
  };
}

describe('reading a gamepad', () => {
  it('names each watched button by pad and index', () => {
    expect([...padCodes(pad({ buttons: [PAD_BUTTON.a] }))]).toEqual(['Pad0:B0']);
    expect([...padCodes(pad({ buttons: [PAD_BUTTON.dpadLeft], index: 2 }))]).toEqual(['Pad2:B14']);
  });

  it('keeps pads apart, so four players never share a code', () => {
    const first = padCodes(pad({ buttons: [PAD_BUTTON.a], index: 0 }));
    const second = padCodes(pad({ buttons: [PAD_BUTTON.a], index: 1 }));
    expect([...first]).not.toEqual([...second]);
  });

  it('reads buttons with no default meaning, since a player may bind them', () => {
    // 10 and 11 are the stick clicks. Unbound codes are ignored by the router, not here.
    expect([...padCodes(pad({ buttons: [10, 11] }))]).toEqual(['Pad0:B10', 'Pad0:B11']);
  });

  it('reads a pushed stick as a direction', () => {
    expect([...padCodes(pad({ axes: [-1, 0, 0, 0] }))]).toEqual(['Pad0:left']);
    expect([...padCodes(pad({ axes: [1, 0, 0, 0] }))]).toEqual(['Pad0:right']);
    expect([...padCodes(pad({ axes: [0, 1, 0, 0] }))]).toEqual(['Pad0:down']);
  });

  it('sits still through the drift a resting stick shows', () => {
    // The probe measured a pad at rest reporting a few hundredths off centre.
    expect([...padCodes(pad({ axes: [-0.03, -0.03, -0.03, -0.03] }))]).toEqual([]);
    expect([...padCodes(pad({ axes: [0.49, 0.49, 0, 0] }))]).toEqual([]);
  });

  it('refuses to read a stick pushed up as anything', () => {
    // Hard drop is a deliberate press, never something a thumb can lean into.
    expect([...padCodes(pad({ axes: [0, -1, 0, 0] }))]).toEqual([]);
  });

  it('lets the stick and the pad ask for the same direction at once', () => {
    const codes = padCodes(pad({ buttons: [PAD_BUTTON.dpadLeft], axes: [-1, 0, 0, 0] }));
    expect([...codes].sort()).toEqual(['Pad0:B14', 'Pad0:left']);
  });
});

describe('turning held state into presses', () => {
  it('reports what changed between two frames', () => {
    const before = new Set(['Pad0:B0', 'Pad0:left']);
    const after = new Set(['Pad0:left', 'Pad0:B1']);

    expect(padTransitions(before, after)).toEqual({
      pressed: ['Pad0:B1'],
      released: ['Pad0:B0'],
    });
  });

  it('says nothing at all while a button is simply held', () => {
    const held = new Set(['Pad0:B0']);
    expect(padTransitions(held, new Set(held))).toEqual({ pressed: [], released: [] });
  });
});
