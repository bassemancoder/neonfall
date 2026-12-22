/**
 * Reads a gamepad into the same code strings the keyboard produces, so everything below
 * the router — bindings, auto shift, per seat routing — is shared rather than duplicated.
 *
 * Indices are the W3C standard mapping, confirmed against an Xbox pad on Windows reporting
 * `mapping: "standard"`, 17 buttons and 4 axes, with the d-pad on 12 to 15 rather than a hat.
 */
export interface PadSnapshot {
  index: number;
  mapping: string;
  buttons: readonly { pressed: boolean }[];
  axes: readonly number[];
}

/** Sticks rest a few hundredths off centre, so the gate sits well clear of that. */
const AXIS_DEADZONE = 0.5;
export const AXIS_NEUTRAL_THRESHOLD = 0.4;

export const PAD_BUTTON = {
  a: 0,
  b: 1,
  x: 2,
  y: 3,
  leftBumper: 4,
  rightBumper: 5,
  leftTrigger: 6,
  rightTrigger: 7,
  view: 8,
  menu: 9,
  leftStick: 10,
  rightStick: 11,
  dpadUp: 12,
  dpadDown: 13,
  dpadLeft: 14,
  dpadRight: 15,
} as const;

/**
 * A raw code names a control on any pad; the prefix says which pad. Keeping the two apart
 * means reassigning a controller cannot invalidate a player's saved button layout.
 */
export function padCode(padIndex: number, raw: string): string {
  return `Pad${padIndex}:${raw}`;
}

export function padButtonRaw(button: number): string {
  return `B${button}`;
}

export function padButtonCode(padIndex: number, button: number): string {
  return padCode(padIndex, padButtonRaw(button));
}

export function padAxisCode(padIndex: number, direction: 'left' | 'right' | 'down'): string {
  return padCode(padIndex, direction);
}

/**
 * Every control currently active on a pad, named without reference to which pad it is.
 * Unbound controls cost nothing downstream, so all of them are read and the bindings decide.
 */
export function rawPadCodes(pad: PadSnapshot): Set<string> {
  const codes = new Set<string>();

  pad.buttons.forEach((button, index) => {
    if (button.pressed) codes.add(padButtonRaw(index));
  });

  const [horizontal = 0, vertical = 0] = pad.axes;
  if (horizontal <= -AXIS_DEADZONE) codes.add('left');
  if (horizontal >= AXIS_DEADZONE) codes.add('right');
  // Only downward: a stick pushed up is not a hard drop, which is a deliberate press.
  if (vertical >= AXIS_DEADZONE) codes.add('down');

  return codes;
}

/**
 * Every code currently active on one pad. Held as a set so the caller can diff frames and
 * synthesise the presses and releases the Gamepad API does not report.
 */
export function padCodes(pad: PadSnapshot): Set<string> {
  return new Set([...rawPadCodes(pad)].map((raw) => padCode(pad.index, raw)));
}

/** The codes that went down and came up between two frames. */
export function padTransitions(
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): { pressed: string[]; released: string[] } {
  const pressed = [...after].filter((code) => !before.has(code));
  const released = [...before].filter((code) => !after.has(code));
  return { pressed, released };
}
