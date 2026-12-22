import type { InputAction } from '@neonfall/core/engine/actions';
import type { PlayerId } from '@neonfall/core/engine/types';
import type { ControlType } from '@neonfall/core/net';
import { AutoRepeat } from './AutoRepeat';
import { bindingsFromSettings, type ControlBinding, type KeyBindings, type LocalBinding } from '../bindings';
import type { InputSettings } from '../settings';
import { PAD_BUTTON, padAxisCode, padButtonCode, type PadSnapshot } from '../gamepad/gamepad';
import { GamepadSteering } from '../gamepad/GamepadSteering';

export interface SeatOptions {
  playerId: PlayerId;
  seat: number;
  emit: (playerId: PlayerId, action: InputAction, controlType: ControlType) => void;
  control: (action: ControlBinding) => void;
  /** Carries the player, unlike control: only this seat's own board should answer. */
  local: (playerId: PlayerId, action: LocalBinding, down: boolean) => void;
  settings: InputSettings;
  now: () => number;
  /** Ticks of the next delivery that ran before this moment, so auto shift counts from the press. */
  ticksBeforePress: () => number;
}

/**
 * One player's keyboard state. Holds no DOM listeners: the router owns the single
 * window listener and dispatches key codes to the seat that owns them.
 */
export class PlayerKeyboard {
  readonly playerId: PlayerId;
  readonly seat: number;

  private bindings: KeyBindings;
  private readonly repeat: AutoRepeat;
  private readonly held = new Set<string>();
  private softDropping = false;
  private options: SeatOptions;
  private readonly gamepadSteering = new GamepadSteering();

  constructor(options: SeatOptions) {
    this.options = options;
    this.playerId = options.playerId;
    this.seat = options.seat;
    this.bindings = bindingsFromSettings(options.settings, options.seat);
    this.repeat = new AutoRepeat({
      dasTicks: options.settings.dasTicks,
      arrTicks: options.settings.arrTicks,
      enabled: options.settings.autoShift,
    });
  }

  configure(settings: InputSettings): void {
    const previous = this.options.settings;
    if ((settings.padForSeat?.[this.seat] ?? this.seat) !== this.padIndex ||
        settings.padBindings?.[this.seat] !== previous.padBindings?.[this.seat] ||
        settings.playerBindings[this.seat] !== previous.playerBindings[this.seat]) {
      this.releaseAll();
    }
    this.options = { ...this.options, settings };
    this.bindings = bindingsFromSettings(settings, this.seat);
    this.repeat.configure({
      dasTicks: settings.dasTicks,
      arrTicks: settings.arrTicks,
      enabled: settings.autoShift,
    });
  }

  private get padIndex(): number {
    return this.options.settings.padForSeat?.[this.seat] ?? this.seat;
  }

  filterGamepadCodes(pads: readonly (PadSnapshot | null)[], codes: Set<string>): void {
    const index = this.padIndex;
    const pad = pads.find((entry) => entry?.index === index) ?? null;
    const dpadSteering = [
      PAD_BUTTON.dpadLeft, PAD_BUTTON.dpadRight, PAD_BUTTON.dpadDown, PAD_BUTTON.dpadUp,
    ].some((button) => pad?.buttons[button]?.pressed &&
      this.bindings.held[padButtonCode(index, button)] !== undefined);
    if (!this.gamepadSteering.allowStick(pad, dpadSteering)) {
      for (const direction of ['left', 'right', 'down'] as const) {
        codes.delete(padAxisCode(index, direction));
      }
    }
  }

  beginPiece(): void {
    this.gamepadSteering.beginPiece();
  }

  /** Returns true when this seat claimed the key. */
  owns(code: string): boolean {
    return (
      this.bindings.held[code] !== undefined ||
      this.bindings.tap[code] !== undefined ||
      this.bindings.control[code] !== undefined ||
      this.bindings.local[code] !== undefined
    );
  }

  ownsGameplay(code: string): boolean {
    return this.bindings.held[code] !== undefined || this.bindings.tap[code] !== undefined ||
      this.bindings.local[code] !== undefined;
  }

  private emit(action: InputAction, code: string | undefined): void {
    this.options.emit(this.playerId, action, code === undefined ? 'unknown' : code.startsWith('Pad') ? 'gamepad' : 'keyboard');
  }

  private heldCodeFor(binding: string): string | undefined {
    let latest: string | undefined;
    for (const code of this.held) {
      if (this.bindings.held[code] === binding) latest = code;
    }
    return latest;
  }

  press(code: string): boolean {
    if (!this.owns(code)) return false;
    if (this.held.has(code)) return true;
    this.held.add(code);

    const control = this.bindings.control[code];
    if (control) {
      this.options.control(control);
      return true;
    }

    const local = this.bindings.local[code];
    if (local) {
      this.options.local(this.playerId, local, true);
      return true;
    }

    const tap = this.bindings.tap[code];
    if (tap) {
      this.emit(tap, code);
      return true;
    }

    const heldBinding = this.bindings.held[code];
    if (!heldBinding) return true;

    if (heldBinding === 'softDrop') {
      if (!this.softDropping) {
        this.softDropping = true;
        this.emit('softDropStart', code);
      }
      return true;
    }

    const direction = heldBinding === 'left' ? -1 : 1;
    if (this.repeat.press(direction, this.options.ticksBeforePress())) {
      this.emit(direction === -1 ? 'moveLeft' : 'moveRight', code);
    }
    return true;
  }

  release(code: string): boolean {
    if (!this.held.delete(code)) return false;

    const local = this.bindings.local[code];
    if (local) {
      this.options.local(this.playerId, local, false);
      return true;
    }

    const heldBinding = this.bindings.held[code];
    if (!heldBinding) return true;

    if (heldBinding === 'softDrop') {
      if (this.softDropping && !this.anyHeldMatching('softDrop')) {
        this.softDropping = false;
        this.emit('softDropStop', code);
      }
      return true;
    }

    const direction = heldBinding === 'left' ? -1 : 1;
    // Releasing one of two bound keys should not cancel a still-held direction.
    if (!this.anyHeldMatching(heldBinding)) this.repeat.release(direction);
    return true;
  }

  private anyHeldMatching(binding: string): boolean {
    return this.heldCodeFor(binding) !== undefined;
  }

  releaseAll(): void {
    this.gamepadSteering.suspend();
    // Letting go has to be announced, or a held highlight outlives the key that raised it.
    for (const code of this.held) {
      const local = this.bindings.local[code];
      if (local) this.options.local(this.playerId, local, false);
    }

    const softDropCode = this.heldCodeFor('softDrop');
    this.held.clear();
    this.repeat.reset();
    if (this.softDropping) {
      this.softDropping = false;
      this.emit('softDropStop', softDropCode);
    }
  }

  /** The engine clears soft drop on spawn, so a still-held key must ask for it again. */
  reassertSoftDrop(): void {
    if (this.softDropping) this.emit('softDropStart', this.heldCodeFor('softDrop'));
  }

  /** Emits auto-repeat moves for elapsed engine ticks. */
  tick(ticks = 1): void {
    const direction = this.repeat.active;
    if (direction === 0) return;

    const moves = this.repeat.tick(ticks);
    const action: InputAction = direction === -1 ? 'moveLeft' : 'moveRight';
    const code = this.heldCodeFor(direction === -1 ? 'left' : 'right');
    for (let i = 0; i < moves; i++) this.emit(action, code);
  }
}
