import { describe, expect, it } from 'vitest';
import { GamepadSteering } from './GamepadSteering';
import type { PadSnapshot } from './gamepad';

const sample = (x: number, y = 0): PadSnapshot => ({
  index: 0, mapping: 'standard', buttons: [], axes: [x, y, 0, 0],
});

describe('per-piece steering policy', () => {
  it('requires a neutral observation before the first stick movement', () => {
    const gate = new GamepadSteering();
    expect(gate.allowStick(sample(0.8), false)).toBe(false);
    expect(gate.allowStick(sample(0), false)).toBe(true);
    expect(gate.allowStick(sample(0.8), false)).toBe(true);
  });

  it('does not mistake threshold chatter or a vertically deflected stick for neutral', () => {
    const gate = new GamepadSteering();
    for (const value of [0.8, 0.51, 0.49, 0.4, -0.4, -0.8]) {
      expect(gate.allowStick(sample(value), false)).toBe(false);
    }
    expect(gate.allowStick(sample(0, -0.8), false)).toBe(false);
    expect(gate.allowStick(sample(0.39, -0.39), false)).toBe(true);
    expect(gate.allowStick(sample(0.8), false)).toBe(true);
  });

  it('keeps D-pad ownership after release, centering, and further stick movement', () => {
    const gate = new GamepadSteering();
    gate.allowStick(sample(0), false);
    expect(gate.allowStick(sample(0.8), true)).toBe(false);
    expect(gate.allowStick(sample(0), false)).toBe(false);
    expect(gate.allowStick(sample(-0.8), false)).toBe(false);
    gate.beginPiece();
    expect(gate.allowStick(sample(-0.8), false)).toBe(false);
    gate.allowStick(sample(0), false);
    expect(gate.allowStick(sample(-0.8), false)).toBe(true);
  });

  it('requires re-centering at each piece, even after analog-only play', () => {
    const gate = new GamepadSteering();
    gate.allowStick(sample(0), false);
    gate.allowStick(sample(0.8), false);
    gate.beginPiece();
    expect(gate.allowStick(sample(0.8), false)).toBe(false);
    gate.allowStick(sample(0), false);
    expect(gate.allowStick(sample(0.8), false)).toBe(true);
  });

  it('lets a held D-pad claim the next piece immediately', () => {
    const gate = new GamepadSteering();
    gate.allowStick(sample(0), true);
    gate.beginPiece();
    expect(gate.allowStick(sample(0), true)).toBe(false);
    expect(gate.allowStick(sample(0.8), false)).toBe(false);
  });

  it('preserves ownership over suspension and disconnect', () => {
    const gate = new GamepadSteering();
    gate.allowStick(sample(0), true);
    gate.suspend();
    expect(gate.allowStick(sample(0), false)).toBe(false);
    expect(gate.allowStick(null, false)).toBe(false);
    expect(gate.allowStick(sample(0.8), false)).toBe(false);
  });
});
