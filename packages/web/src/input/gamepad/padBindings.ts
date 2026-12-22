import { PAD_BUTTON, padButtonRaw, padCode } from './gamepad';
import type { KeyBindings } from '../bindings';

/**
 * A pad layout in raw codes, following the console convention: the stick and pad steer, up
 * drops, and the face buttons turn the piece. Raw codes name no particular controller, so a
 * player keeps their layout when they are handed a different pad. Gameplay gives D-pad
 * steering ownership of each piece once used; the reader still exposes both sources.
 */
export const DEFAULT_PAD_LAYOUT: KeyBindings = {
  held: {
    [padButtonRaw(PAD_BUTTON.dpadLeft)]: 'left',
    [padButtonRaw(PAD_BUTTON.dpadRight)]: 'right',
    [padButtonRaw(PAD_BUTTON.dpadDown)]: 'softDrop',
    left: 'left',
    right: 'right',
    down: 'softDrop',
  },
  tap: {
    [padButtonRaw(PAD_BUTTON.a)]: 'rotateCw',
    [padButtonRaw(PAD_BUTTON.b)]: 'rotateCcw',
    [padButtonRaw(PAD_BUTTON.x)]: 'rotateCcw',
    [padButtonRaw(PAD_BUTTON.y)]: 'rotateCw',
    [padButtonRaw(PAD_BUTTON.dpadUp)]: 'hardDrop',
    [padButtonRaw(PAD_BUTTON.leftBumper)]: 'hold',
    [padButtonRaw(PAD_BUTTON.rightBumper)]: 'tilt',
  },
  // Any pad can call for a pause, unlike the keyboard where it belongs to seat one.
  control: {
    [padButtonRaw(PAD_BUTTON.menu)]: 'pause',
    [padButtonRaw(PAD_BUTTON.view)]: 'pause',
  },
  local: { [padButtonRaw(PAD_BUTTON.rightTrigger)]: 'identify' },
};

/** Stamps a layout onto one controller, so seat two only ever answers to its own pad. */
export function padBindings(
  padIndex: number,
  layout: KeyBindings = DEFAULT_PAD_LAYOUT,
): KeyBindings {
  const stamp = <T extends string>(codes: Record<string, T>): Record<string, T> =>
    Object.fromEntries(
      Object.entries(codes).map(([raw, action]) => [padCode(padIndex, raw), action]),
    ) as Record<string, T>;

  return {
    held: stamp(layout.held),
    tap: stamp(layout.tap),
    control: stamp(layout.control),
    local: stamp(layout.local ?? {}),
  };
}

const AXIS_LABELS: Record<string, string> = {
  left: 'Stick left',
  right: 'Stick right',
  down: 'Stick down',
};

const BUTTON_LABELS: Record<number, string> = {
  [PAD_BUTTON.a]: 'A',
  [PAD_BUTTON.b]: 'B',
  [PAD_BUTTON.x]: 'X',
  [PAD_BUTTON.y]: 'Y',
  [PAD_BUTTON.leftBumper]: 'LB',
  [PAD_BUTTON.rightBumper]: 'RB',
  [PAD_BUTTON.leftTrigger]: 'LT',
  [PAD_BUTTON.rightTrigger]: 'RT',
  [PAD_BUTTON.leftStick]: 'L3',
  [PAD_BUTTON.rightStick]: 'R3',
  [PAD_BUTTON.view]: 'View',
  [PAD_BUTTON.menu]: 'Menu',
  [PAD_BUTTON.dpadUp]: 'D-pad up',
  [PAD_BUTTON.dpadDown]: 'D-pad down',
  [PAD_BUTTON.dpadLeft]: 'D-pad left',
  [PAD_BUTTON.dpadRight]: 'D-pad right',
};

/** Xbox names, since that is what is printed on the pad in the player's hands. */
export function padCodeLabel(raw: string): string {
  const axis = AXIS_LABELS[raw];
  if (axis) return axis;

  const button = Number(raw.slice(1));
  return BUTTON_LABELS[button] ?? `Button ${button}`;
}
