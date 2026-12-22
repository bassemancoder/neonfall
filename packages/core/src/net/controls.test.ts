import { describe, expect, it } from 'vitest';
import { CONTROL_TYPES, ControlUsage, isControlType } from './controls';

describe('control attribution', () => {
  it('validates only supported control types', () => {
    for (const type of CONTROL_TYPES) expect(isControlType(type)).toBe(true);
    for (const value of [null, undefined, '', 'xbox', 'Keyboard', 1, {}]) {
      expect(isControlType(value)).toBe(false);
    }
  });

  it('counts gameplay actions rather than the last control used', () => {
    const usage = new ControlUsage();
    expect(usage.controlType).toBe('unknown');
    usage.record('moveLeft', 'keyboard');
    usage.record('rotateCw', 'keyboard');
    usage.record('hardDrop', 'keyboard');
    usage.record('hold', 'gamepad');
    expect(usage.controlType).toBe('keyboard');
  });

  it('breaks ties with the most recent action among the tied controls', () => {
    const usage = new ControlUsage();
    usage.record('moveLeft', 'keyboard');
    usage.record('moveLeft', 'gamepad');
    expect(usage.controlType).toBe('gamepad');
    usage.record('moveLeft', 'keyboard');
    expect(usage.controlType).toBe('keyboard');
    usage.record('moveDown', 'touch');
    expect(usage.controlType).toBe('keyboard');
    usage.record('hardDrop', 'touch');
    expect(usage.controlType).toBe('touch');
  });

  it('counts repeats and soft-drop requests but excludes releases', () => {
    const usage = new ControlUsage();
    usage.record('softDropStart', 'keyboard');
    for (let i = 0; i < 10; i++) usage.record('softDropStop', 'gamepad');
    expect(usage.controlType).toBe('keyboard');
    for (let i = 0; i < 3; i++) usage.record('moveRight', 'gamepad');
    expect(usage.controlType).toBe('gamepad');
  });

  it('aggregates team actions, including unknown-source participants', () => {
    const usage = new ControlUsage();
    for (let i = 0; i < 30; i++) usage.record('moveLeft', 'keyboard');
    for (let teammate = 0; teammate < 3; teammate++) {
      for (let i = 0; i < 15; i++) usage.record('moveDown', 'touch');
    }
    expect(usage.controlType).toBe('touch');
    for (let i = 0; i < 46; i++) usage.record('moveLeft');
    expect(usage.controlType).toBe('unknown');
    usage.reset();
    expect(usage.controlType).toBe('unknown');
    usage.record('hold', 'gamepad');
    expect(usage.controlType).toBe('gamepad');
  });
});
