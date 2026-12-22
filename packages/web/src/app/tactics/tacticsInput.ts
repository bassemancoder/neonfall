import type { InputAction } from '@neonfall/core/engine/actions';
import type { KeyBindings } from '@/input/bindings';

export type TacticsCommand =
  | 'left' | 'right' | 'down' | 'cw' | 'ccw' | 'flip' | 'tilt' | 'drop' | 'hold' | 'action' | 'pick0' | 'pick1' | 'nextPick' | 'menu';

/** The shared touch and seat input's actions as Tactics steps; soft drop start/stop are handled apart. */
export const ACTION_COMMANDS: Partial<Record<InputAction, TacticsCommand>> = {
  moveLeft: 'left', moveRight: 'right', moveDown: 'down', rotateCw: 'cw', rotateCcw: 'ccw', rotateFlip: 'flip',
  tilt: 'tilt', hardDrop: 'drop', hold: 'hold',
};

const HELD: Record<string, TacticsCommand> = { left: 'left', right: 'right', softDrop: 'down' };
const TAP: Record<string, TacticsCommand> = {
  rotateCw: 'cw', rotateCcw: 'ccw', rotateFlip: 'flip', tilt: 'tilt', hardDrop: 'drop', hold: 'hold',
};

const EXTRA_KEYS: Record<string, TacticsCommand> = {
  KeyB: 'action', Escape: 'menu', Digit1: 'pick0', Digit2: 'pick1', Numpad1: 'pick0', Numpad2: 'pick1',
};

// Face buttons and bumpers already steer: the left trigger switches market piece, the right one cycles Build, Burn, Blow.
const EXTRA_PAD: Record<string, TacticsCommand> = { B6: 'nextPick', B7: 'action' };

/** Tactics-only controls outside the shared layout, listed read-only in Settings; they cannot be rebound. */
export const TACTICS_FIXED_CONTROLS = [
  { id: 'action', label: 'Build, Blow or Burn', keys: ['KeyB'], pads: ['B7'] },
  { id: 'market', label: 'Pick a market piece', keys: ['Digit1', 'Digit2'], pads: ['B6'] },
] as const;

function fromBindings(bindings: KeyBindings, code: string): TacticsCommand | null {
  const held = bindings.held[code];
  if (held) return HELD[held] ?? null;
  const tap = bindings.tap[code];
  if (tap) return TAP[tap] ?? null;
  return bindings.control[code] === 'pause' ? 'menu' : null;
}

/** Pass-the-phone play shares one set of controls, so seat one's layout drives every turn. */
export function keyCommand(bindings: KeyBindings, code: string): TacticsCommand | null {
  return fromBindings(bindings, code) ?? EXTRA_KEYS[code] ?? null;
}

/** Any controller may take the turn, so codes are matched without their pad prefix. */
export function padCommand(layout: KeyBindings, code: string): TacticsCommand | null {
  const raw = code.slice(code.indexOf(':') + 1);
  return fromBindings(layout, raw) ?? EXTRA_PAD[raw] ?? null;
}
