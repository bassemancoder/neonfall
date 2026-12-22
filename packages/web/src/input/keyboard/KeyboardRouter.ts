import type { InputAction } from '@neonfall/core/engine/actions';
import type { PlayerId } from '@neonfall/core/engine/types';
import type { ControlType } from '@neonfall/core/net';
import { bindingsFromSettings, shouldPreventDefault, type ControlBinding, type KeyBindings, type LocalBinding } from '../bindings';
import { PlayerKeyboard } from './PlayerKeyboard';
import type { InputSettings } from '../settings';
import type { PadSnapshot } from '../gamepad/gamepad';

export interface KeyboardSeat {
  playerId: PlayerId;
  /** Selects the binding layout, so a player keeps their keys wherever they sit. */
  seat: number;
}

export interface KeyboardRouterOptions {
  players: KeyboardSeat[];
  emit: (playerId: PlayerId, action: InputAction, controlType: ControlType) => void;
  control: (action: ControlBinding) => void;
  local?: (playerId: PlayerId, action: LocalBinding, down: boolean) => void;
  settings: InputSettings;
  now?: () => number;
  /** Ticks of the next delivery that ran before a press; they never count toward auto shift. */
  ticksBeforePress?: () => number;
}

/**
 * Fans one keyboard out to several seats. A single window listener resolves each key
 * code to the seat that claims it, so local multiplayer needs no extra plumbing.
 */
export class KeyboardRouter {
  private readonly seats: PlayerKeyboard[];
  private controlBindings: KeyBindings['control'];
  private readonly control: (action: ControlBinding) => void;
  private readonly heldControls = new Set<string>();
  private target: EventTarget | null = null;

  constructor(options: KeyboardRouterOptions) {
    this.controlBindings = bindingsFromSettings(options.settings).control;
    this.control = options.control;
    const now = options.now ?? (() => performance.now());
    const local = options.local ?? (() => {});
    const ticksBeforePress = options.ticksBeforePress ?? (() => 0);
    this.seats = options.players.map(
      (player) =>
        new PlayerKeyboard({
          playerId: player.playerId,
          seat: player.seat,
          emit: options.emit,
          control: options.control,
          local,
          settings: options.settings,
          now,
          ticksBeforePress,
        }),
    );
  }

  configure(settings: InputSettings): void {
    this.controlBindings = bindingsFromSettings(settings).control;
    for (const seat of this.seats) seat.configure(settings);
  }

  attach(target: EventTarget): void {
    this.detach();
    this.target = target;
    target.addEventListener('keydown', this.onKeyDown as EventListener);
    target.addEventListener('keyup', this.onKeyUp as EventListener);
    target.addEventListener('blur', this.onBlur);
  }

  detach(): void {
    this.target?.removeEventListener('keydown', this.onKeyDown as EventListener);
    this.target?.removeEventListener('keyup', this.onKeyUp as EventListener);
    this.target?.removeEventListener('blur', this.onBlur);
    this.target = null;
    this.releaseAll();
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    if (shouldPreventDefault(event.code)) event.preventDefault();
    this.press(event.code);
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    this.release(event.code);
  };

  private onBlur = (): void => {
    this.releaseAll();
  };

  /** Delivered to the first seat that claims the key, so seats never double-fire. */
  press(code: string): boolean {
    if (this.seats.length === 0) {
      const action = this.controlBindings[code];
      if (!action) return false;
      if (!this.heldControls.has(code)) {
        this.heldControls.add(code);
        this.control(action);
      }
      return true;
    }
    for (const seat of this.seats) {
      if (seat.ownsGameplay(code) && seat.press(code)) return true;
    }
    for (const seat of this.seats) {
      if (seat.press(code)) return true;
    }
    return false;
  }

  release(code: string): boolean {
    let handled = this.heldControls.delete(code);
    for (const seat of this.seats) handled = seat.release(code) || handled;
    return handled;
  }

  releaseAll(): void {
    this.heldControls.clear();
    for (const seat of this.seats) seat.releaseAll();
  }

  reassertSoftDrop(playerId: PlayerId): void {
    this.seats.find((seat) => seat.playerId === playerId)?.reassertSoftDrop();
  }

  filterGamepadCodes(pads: readonly (PadSnapshot | null)[], codes: ReadonlySet<string>): Set<string> {
    const permitted = new Set(codes);
    for (const seat of this.seats) seat.filterGamepadCodes(pads, permitted);
    return permitted;
  }

  beginPiece(playerId: PlayerId): void {
    this.seats.find((seat) => seat.playerId === playerId)?.beginPiece();
  }

  tick(ticks = 1): void {
    for (const seat of this.seats) seat.tick(ticks);
  }
}
