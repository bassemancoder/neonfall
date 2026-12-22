import { afterEach, describe, expect, it, vi } from 'vitest';
import { TouchControls } from './TouchControls';
import { DEFAULT_INPUT_SETTINGS } from '../settings';
import type { GestureFrame } from './gestureLogic';

const controls = new Set<TouchControls>();
afterEach(() => {
  for (const input of controls) input.dispose();
  controls.clear();
});

function harness() {
  const releasePointerCapture = vi.fn();
  const element: EventTarget = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({
      x: 0, y: 0, left: 0, top: 0, width: 300, height: 600, right: 300, bottom: 600,
      toJSON: () => ({}),
    }),
    hasPointerCapture: vi.fn(() => true),
    releasePointerCapture,
  });
  const emit = vi.fn();
  const input = new TouchControls(element as HTMLElement, DEFAULT_INPUT_SETTINGS, emit);
  controls.add(input);
  const pointer = (type: string, pointerId = 1) => {
    element.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX: 150, clientY: 300 }));
  };
  const frame = (overrides: Partial<Omit<GestureFrame, 'x' | 'y'>> = {}) => {
    input.handle(
      { first: false, last: false, mx: 0, my: 0, vy: 0, dy: 0, touches: 1, ...overrides },
      new Event('touchmove'),
    );
  };
  const tap = () => {
    pointer('pointerdown');
    frame({ first: true });
    pointer('pointerup');
    frame({ last: true });
  };
  input.setEnabled(true);
  return { input, emit, pointer, frame, tap, element, releasePointerCapture };
}

describe('session-owned touch input', () => {
  it('requires a fresh gesture after disabling and re-enabling input', () => {
    const h = harness();
    h.pointer('pointerdown');
    h.frame({ first: true });
    h.input.setEnabled(false);
    h.input.setEnabled(true);
    h.frame({ mx: 52 });
    h.pointer('pointerup');
    h.frame({ last: true, mx: 52 });
    expect(h.emit).not.toHaveBeenCalled();
    h.tap();
    expect(h.emit).toHaveBeenCalledExactlyOnceWith('rotateCw', 'touch');
  });

  it('tracks release during a pause without carrying the pointer into the next tap', () => {
    const h = harness();
    h.pointer('pointerdown');
    h.frame({ first: true });
    h.input.setEnabled(false);
    h.pointer('pointerup');
    h.frame({ last: true });
    h.input.setEnabled(true);
    h.tap();
    expect(h.emit).toHaveBeenCalledExactlyOnceWith('rotateCw', 'touch');
  });

  it('ignores gestures that began while input was disabled', () => {
    const h = harness();
    h.input.setEnabled(false);
    h.pointer('pointerdown');
    h.frame({ first: true });
    h.input.setEnabled(true);
    h.pointer('pointerup');
    h.frame({ last: true });
    expect(h.emit).not.toHaveBeenCalled();
    h.tap();
    expect(h.emit).toHaveBeenCalledExactlyOnceWith('rotateCw', 'touch');
  });

  it('cancels rather than rotating on pointer cancellation', () => {
    const h = harness();
    h.pointer('pointerdown');
    h.frame({ first: true });
    h.pointer('pointercancel');
    h.frame({ last: true });
    expect(h.emit).not.toHaveBeenCalled();
    h.tap();
    expect(h.emit).toHaveBeenCalledExactlyOnceWith('rotateCw', 'touch');
  });

  it('counts multiple fingers without leaking them into the next gesture', () => {
    const h = harness();
    h.pointer('pointerdown', 1);
    h.frame({ first: true });
    h.pointer('pointerdown', 2);
    h.pointer('pointerup', 1);
    h.frame({ last: true });
    h.pointer('pointerup', 2);
    expect(h.emit).toHaveBeenCalledExactlyOnceWith('hold', 'touch');
    h.tap();
    expect(h.emit).toHaveBeenLastCalledWith('rotateCw', 'touch');
  });

  it('uses the latest settings without replacing the session', () => {
    const h = harness();
    h.input.configure({ ...DEFAULT_INPUT_SETTINGS, tapRotation: 'ccw' });
    h.tap();
    expect(h.emit).toHaveBeenCalledExactlyOnceWith('rotateCcw', 'touch');
  });

  it('re-anchors a held gesture on spawn, but cancels it on an interruption', () => {
    const h = harness();
    h.pointer('pointerdown');
    h.frame({ first: true });
    h.frame({ mx: 52 });
    expect(h.emit).toHaveBeenCalledTimes(2);
    h.input.rebaseGesture();
    h.frame({ mx: 78 });
    expect(h.emit).toHaveBeenCalledTimes(3);
    h.input.cancelGesture();
    h.frame({ mx: 104 });
    h.pointer('pointerup');
    h.frame({ last: true, mx: 104 });
    expect(h.emit).toHaveBeenCalledTimes(3);
  });

  it('releases captures and removes listeners on disposal; a new instance has no old gesture', () => {
    const old = harness();
    const remove = vi.spyOn(old.element, 'removeEventListener');
    old.pointer('pointerdown', 7);
    old.frame({ first: true });
    old.input.dispose();
    old.input.dispose();
    expect(remove).toHaveBeenCalledTimes(3);
    expect(old.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(7);
    old.input.setEnabled(true);
    old.frame({ mx: 52, last: true });
    old.tap();
    expect(old.emit).not.toHaveBeenCalled();

    const next = harness();
    next.frame({ last: true });
    expect(next.emit).not.toHaveBeenCalled();
    next.tap();
    expect(next.emit).toHaveBeenCalledExactlyOnceWith('rotateCw', 'touch');
  });
});
