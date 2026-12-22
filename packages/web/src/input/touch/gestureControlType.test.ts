import { describe, expect, it } from 'vitest';
import { gestureControlType } from './gestureControlType';

describe('gesture control source', () => {
  it('recognizes touch pointer and native touch events', () => {
    expect(gestureControlType({ type: 'pointermove', pointerType: 'touch' })).toBe('touch');
    expect(gestureControlType({ type: 'touchend' })).toBe('touch');
  });

  it('does not label mouse, pen or unspecified pointers as touch', () => {
    for (const pointerType of ['mouse', 'pen', '']) {
      expect(gestureControlType({ type: 'pointerdown', pointerType })).toBe('unknown');
    }
    expect(gestureControlType({ type: 'mousedown' })).toBe('unknown');
  });
});
