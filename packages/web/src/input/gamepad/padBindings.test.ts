import { describe, expect, it } from 'vitest';
import { bindingsFromSettings, keyFor, withKey } from '../bindings';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '../settings';
import { DEFAULT_PAD_LAYOUT, padBindings, padCodeLabel } from './padBindings';

const settingsWith = (patch: Partial<InputSettings>): InputSettings => ({
  ...DEFAULT_INPUT_SETTINGS,
  ...patch,
});

describe('pad layouts', () => {
  it('stamps a layout onto the pad that seat is holding', () => {
    const stamped = padBindings(2);
    expect(stamped.tap['Pad2:B0']).toBe('rotateCw');
    expect(stamped.held['Pad2:left']).toBe('left');
  });

  it('keeps a rebound button when the seat is handed a different controller', () => {
    const layout = withKey(DEFAULT_PAD_LAYOUT, 'hardDrop', 'B3');

    expect(keyFor(padBindings(0, layout), 'hardDrop')).toBe('Pad0:B3');
    expect(keyFor(padBindings(3, layout), 'hardDrop')).toBe('Pad3:B3');
  });

  it('gives a seat the controller it was assigned rather than its own index', () => {
    const settings = settingsWith({ padForSeat: [1, 0, 2, 3] });

    expect(bindingsFromSettings(settings, 0).tap['Pad1:B0']).toBe('rotateCw');
    expect(bindingsFromSettings(settings, 1).tap['Pad0:B0']).toBe('rotateCw');
  });

  it('lets a key and a pad button drive the same move at once', () => {
    const bindings = bindingsFromSettings(DEFAULT_INPUT_SETTINGS, 0);

    expect(bindings.held['ArrowLeft']).toBe('left');
    expect(bindings.held['Pad0:B14']).toBe('left');
  });

  it('gives every configured seat Tilt and retains a separate Hold binding', () => {
    const tiltKeys = ['KeyC', 'KeyR', 'KeyY', 'Numpad3'];
    const holdKeys = ['ShiftRight', 'KeyE', 'KeyO', 'Numpad9'];
    for (let seat = 0; seat < 4; seat++) {
      const bindings = bindingsFromSettings(DEFAULT_INPUT_SETTINGS, seat);
      expect(bindings.tap[tiltKeys[seat]!]).toBe('tilt');
      expect(bindings.tap[holdKeys[seat]!]).toBe('hold');
      expect(bindings.tap[`Pad${seat}:B5`]).toBe('tilt');
      expect(bindings.tap[`Pad${seat}:B4`]).toBe('hold');
    }
  });

  it('falls back to the stock layout for a seat that has never been touched', () => {
    const settings = settingsWith({ padBindings: [] });
    expect(bindingsFromSettings(settings, 0).tap['Pad0:B12']).toBe('hardDrop');
  });

  it('names buttons as they are printed on the pad', () => {
    expect(padCodeLabel('B0')).toBe('A');
    expect(padCodeLabel('B12')).toBe('D-pad up');
    expect(padCodeLabel('B7')).toBe('RT');
    expect(padCodeLabel('left')).toBe('Stick left');
    expect(padCodeLabel('B16')).toBe('Button 16');
  });
});
