import type { InputAction } from '@neonfall/core/engine/actions';
import { MAX_PLAYERS } from '@neonfall/core/engine/constants';
import { padBindings } from './gamepad/padBindings';
import type { InputSettings } from './settings';

export type HeldBinding = 'left' | 'right' | 'softDrop';
export type TapBinding = Extract<
  InputAction,
  'rotateCw' | 'rotateCcw' | 'rotateFlip' | 'tilt' | 'hardDrop' | 'hold'
>;
export type ControlBinding = 'pause' | 'restart';
/** Acts on this device alone and is never sent to the server, unlike a game action. */
export type LocalBinding = 'identify';

export interface KeyBindings {
  held: Record<string, HeldBinding>;
  tap: Record<string, TapBinding>;
  control: Record<string, ControlBinding>;
  local: Record<string, LocalBinding>;
}

export const MAX_LOCAL_PLAYERS = MAX_PLAYERS;

/**
 * One layout per seat, chosen so two players can sit comfortably at one keyboard.
 * Pause and restart belong to seat one only.
 */
export const DEFAULT_PLAYER_BINDINGS: readonly KeyBindings[] = [
  {
    held: { ArrowLeft: 'left', ArrowRight: 'right', ArrowDown: 'softDrop' },
    tap: {
      ArrowUp: 'rotateCw',
      KeyX: 'rotateCw',
      KeyZ: 'rotateCcw',
      ControlRight: 'rotateCcw',
      Space: 'hardDrop',
      KeyC: 'tilt',
      ShiftRight: 'hold',
    },
    control: { Escape: 'pause', KeyP: 'pause', KeyR: 'restart' },
    local: { Slash: 'identify' },
  },
  {
    held: { KeyA: 'left', KeyD: 'right', KeyS: 'softDrop' },
    tap: { KeyW: 'rotateCw', KeyQ: 'rotateCcw', KeyR: 'tilt', KeyE: 'hold', ShiftLeft: 'hardDrop' },
    control: {},
    local: { KeyF: 'identify' },
  },
  {
    held: { KeyJ: 'left', KeyL: 'right', KeyK: 'softDrop' },
    tap: { KeyI: 'rotateCw', KeyU: 'rotateCcw', KeyY: 'tilt', KeyO: 'hold', KeyN: 'hardDrop' },
    control: {},
    local: { KeyH: 'identify' },
  },
  {
    held: { Numpad4: 'left', Numpad6: 'right', Numpad5: 'softDrop' },
    tap: { Numpad8: 'rotateCw', Numpad7: 'rotateCcw', Numpad3: 'tilt', Numpad9: 'hold', Numpad0: 'hardDrop' },
    control: {},
    local: { Numpad1: 'identify' },
  },
  ...Array.from({ length: MAX_LOCAL_PLAYERS - 4 }, () => ({ held: {}, tap: {}, control: {}, local: {} })),
];

export const DEFAULT_BINDINGS: KeyBindings = DEFAULT_PLAYER_BINDINGS[0] as KeyBindings;

/** Copied rather than shared, so rebinding one seat cannot reach into the defaults. */
export function cloneBindings(bindings: KeyBindings): KeyBindings {
  return {
    held: { ...bindings.held },
    tap: { ...bindings.tap },
    control: { ...bindings.control },
    local: { ...bindings.local },
  };
}

/** Keys the browser would otherwise scroll or activate with. */
export function shouldPreventDefault(code: string): boolean {
  return (
    code === 'Space' ||
    code === 'ArrowUp' ||
    code === 'ArrowDown' ||
    code === 'ArrowLeft' ||
    code === 'ArrowRight'
  );
}

/**
 * A seat's layout, falling back to the stock one until the player rebinds anything. The pad
 * half is stamped with that seat's controller index, so it cannot collide with a key or with
 * another seat.
 */
export function bindingsFromSettings(settings: InputSettings, seat = 0): KeyBindings {
  const base = (DEFAULT_PLAYER_BINDINGS[seat] ?? DEFAULT_BINDINGS) as KeyBindings;
  const source = settings.playerBindings[seat] ?? base;
  const pad = padBindings(settings.padForSeat?.[seat] ?? seat, settings.padBindings?.[seat]);

  return {
    held: { ...source.held, ...pad.held },
    tap: { ...source.tap, ...pad.tap },
    control: { ...source.control, ...pad.control },
    // Saves written before identify existed have no local table at all.
    local: { ...(source.local ?? base.local), ...pad.local },
  };
}

export interface BindingConflict {
  code: string;
  seats: number[];
}

/** Two seats sharing a key would make one of them unplayable, so the UI must warn. */
export function findConflicts(bindings: readonly KeyBindings[]): BindingConflict[] {
  const owners = new Map<string, number[]>();

  bindings.forEach((binding, seat) => {
    const codes = [
      ...Object.keys(binding.held),
      ...Object.keys(binding.tap),
      ...Object.keys(binding.local ?? {}),
    ];
    for (const code of codes) {
      const seats = owners.get(code) ?? [];
      if (!seats.includes(seat)) seats.push(seat);
      owners.set(code, seats);
    }
  });

  return [...owners.entries()]
    .filter(([, seats]) => seats.length > 1)
    .map(([code, seats]) => ({ code, seats }));
}

export type BindableAction = HeldBinding | TapBinding | LocalBinding;

export const BINDABLE_ACTIONS: readonly BindableAction[] = [
  'left',
  'right',
  'softDrop',
  'rotateCw',
  'rotateCcw',
  'tilt',
  'hardDrop',
  'hold',
  'identify',
];

export const ACTION_LABELS: Record<BindableAction, string> = {
  left: 'Move left',
  right: 'Move right',
  softDrop: 'Soft drop',
  rotateCw: 'Rotate CW',
  rotateCcw: 'Rotate CCW',
  rotateFlip: 'Rotate 180',
  tilt: 'Tilt (Projected 3D)',
  hardDrop: 'Hard drop',
  hold: 'Hold',
  identify: 'Which one is mine',
};

const HELD_ACTIONS: readonly BindableAction[] = ['left', 'right', 'softDrop'];
const LOCAL_ACTIONS: readonly BindableAction[] = ['identify'];

export function isHeldAction(action: BindableAction): action is HeldBinding {
  return HELD_ACTIONS.includes(action);
}

export function isLocalAction(action: BindableAction): action is LocalBinding {
  return LOCAL_ACTIONS.includes(action);
}

function tableFor(bindings: KeyBindings, action: BindableAction): Record<string, string> {
  // Settings reads stored layouts straight from disk, and old saves have no local table.
  if (isLocalAction(action)) return bindings.local ?? {};
  return isHeldAction(action) ? bindings.held : bindings.tap;
}

/** First key currently bound to an action, for display in settings. */
export function keyFor(bindings: KeyBindings, action: BindableAction): string | null {
  for (const [code, bound] of Object.entries(tableFor(bindings, action))) {
    if (bound === action) return code;
  }
  return null;
}

/** Rebinding drops any previous key for that action on the same seat. */
export function withKey(
  bindings: KeyBindings,
  action: BindableAction,
  code: string,
): KeyBindings {
  const held = { ...bindings.held };
  const tap = { ...bindings.tap };
  const local = { ...bindings.local };
  for (const [existing, bound] of Object.entries(held)) {
    if (bound === action) delete held[existing];
  }
  for (const [existing, bound] of Object.entries(tap)) {
    if (bound === action) delete tap[existing];
  }
  for (const [existing, bound] of Object.entries(local)) {
    if (bound === action) delete local[existing];
  }
  delete held[code];
  delete tap[code];
  delete local[code];

  if (isLocalAction(action)) local[code] = action;
  else if (isHeldAction(action)) held[code] = action;
  else tap[code] = action as TapBinding;

  return { held, tap, local, control: { ...bindings.control } };
}

/** Turns a KeyboardEvent.code into something readable on a settings screen. */
export function describeKey(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`;
  if (code.startsWith('Arrow')) return `${code.slice(5)} \u2191`.replace('\u2191', 'arrow');
  if (code === 'Space') return 'Space';
  if (code === 'ShiftLeft') return 'L Shift';
  if (code === 'ShiftRight') return 'R Shift';
  if (code === 'ControlLeft') return 'L Ctrl';
  if (code === 'ControlRight') return 'R Ctrl';
  return code;
}
