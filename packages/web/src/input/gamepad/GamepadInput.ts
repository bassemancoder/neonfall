import { AXIS_NEUTRAL_THRESHOLD, padCode, padCodes, padTransitions, type PadSnapshot } from './gamepad';

export type MenuAction =
  'up' | 'down' | 'left' | 'right' | 'accept' | 'back' | 'menu' | 'scrollUp' | 'scrollDown';

export function menuAction(code: string): MenuAction | undefined {
  const raw = code.slice(code.indexOf(':') + 1);
  const actions: Record<string, MenuAction> = {
    B0: 'accept',
    B1: 'back',
    B8: 'menu',
    B9: 'menu',
    B12: 'up',
    B13: 'down',
    B14: 'left',
    B15: 'right',
    menuUp: 'up',
    menuDown: 'down',
    menuLeft: 'left',
    menuRight: 'right',
    scrollUp: 'scrollUp',
    scrollDown: 'scrollDown',
  };
  return actions[raw];
}

export interface GamepadScope {
  priority: number;
  repeat?: boolean;
  press: (code: string) => void;
  release?: (code: string) => void;
  cancel?: () => void;
  /** The browser or OS Back button, routed like this scope's own back action. */
  systemBack?: () => void;
  /** Filter before diffing so suppressed inputs release before a new control takes over. */
  filter?: (pads: readonly (PadSnapshot | null)[], codes: ReadonlySet<string>) => Set<string>;
}

export class GamepadInput {
  private scopes: GamepadScope[] = [];
  private active: GamepadScope | undefined;
  private held = new Set<string>();
  private blocked = new Set<string>();
  private repeatCode: string | null = null;
  private repeatAt = 0;
  private suspended = false;

  owns(scope: GamepadScope): boolean {
    return this.active === scope;
  }

  subscribe(scope: GamepadScope): () => void {
    this.scopes.push(scope);
    this.selectScope();
    return () => {
      this.scopes = this.scopes.filter((entry) => entry !== scope);
      this.selectScope();
    };
  }

  private selectScope(): void {
    const next = this.scopes.reduce<GamepadScope | undefined>(
      (best, entry) => (!best || entry.priority >= best.priority ? entry : best),
      undefined,
    );
    if (next === this.active) return;
    this.reset();
    this.active = next;
  }

  reset(): void {
    this.active?.cancel?.();
    this.blocked = new Set(this.held);
    this.repeatCode = null;
  }

  /** Delivers a system Back to the active scope only, reporting whether it had a handler. */
  systemBack(): boolean {
    const handler = this.active?.systemBack;
    if (!handler) return false;
    this.reset();
    handler();
    return true;
  }

  suspend(): void {
    this.suspended = true;
    this.reset();
  }

  resume(): void {
    this.suspended = false;
  }

  pollCurrent(time = performance.now()): void {
    this.poll(navigator.getGamepads?.() ?? [], time, this.suspended || document.hidden);
  }

  poll(pads: readonly (PadSnapshot | null)[], time: number, suspended = false): void {
    const raw = this.readControls(pads);
    const scope = this.active;
    const next = !suspended && scope?.filter ? scope.filter(pads, raw) : raw;
    const { pressed, released } = padTransitions(this.held, next);
    this.held = next;
    if (suspended) {
      this.reset();
      return;
    }
    this.releaseControls(released, scope);
    for (const code of pressed) {
      if (!scope || this.blocked.has(code)) continue;
      const action = menuAction(code);
      if (scope.repeat && !action) continue;
      if (scope.repeat && action && !['accept', 'back', 'menu'].includes(action)) {
        this.repeatCode = code;
        this.repeatAt = time + 350;
      } else if (scope.repeat) {
        this.repeatCode = null;
      }
      scope.press(code);
      if (scope !== this.active || scope.priority > 0) return;
    }
    this.repeatControl(scope, time);
  }

  private readControls(pads: readonly (PadSnapshot | null)[]): Set<string> {
    const raw = new Set<string>();
    for (const pad of [...pads]
      .filter((pad): pad is PadSnapshot => pad !== null)
      .sort((first, second) => first.index - second.index)) {
      for (const code of padCodes(pad)) raw.add(code);
      const axes: [string, number][] = [
        ['menuUp', -(pad.axes[1] ?? 0)],
        ['menuDown', pad.axes[1] ?? 0],
        ['menuLeft', -(pad.axes[0] ?? 0)],
        ['menuRight', pad.axes[0] ?? 0],
        ['scrollUp', -(pad.axes[3] ?? 0)],
        ['scrollDown', pad.axes[3] ?? 0],
      ];
      for (const [direction, value] of axes) {
        const code = padCode(pad.index, direction);
        if (value >= (this.held.has(code) ? AXIS_NEUTRAL_THRESHOLD : 0.6)) raw.add(code);
      }
    }
    return raw;
  }

  private releaseControls(released: Iterable<string>, scope: GamepadScope | undefined): void {
    for (const code of released) {
      if (!this.blocked.delete(code)) scope?.release?.(code);
      if (this.repeatCode === code) this.repeatCode = null;
    }
  }

  private repeatControl(scope: GamepadScope | undefined, time: number): void {
    if (
      scope?.repeat &&
      this.repeatCode &&
      time >= this.repeatAt &&
      !this.blocked.has(this.repeatCode)
    ) {
      this.repeatAt = time + 120;
      scope.press(this.repeatCode);
    }
  }
}

export const gamepadInput = new GamepadInput();

export function startGamepadInput(): () => void {
  let frame = 0;
  gamepadInput.resume();
  const blur = () => gamepadInput.suspend();
  const focus = () => gamepadInput.resume();
  const pointer = () => {
    delete document.body.dataset.gamepad;
  };
  const poll = (time: number) => {
    gamepadInput.pollCurrent(time);
    frame = requestAnimationFrame(poll);
  };
  frame = requestAnimationFrame(poll);
  window.addEventListener('blur', blur);
  window.addEventListener('focus', focus);
  window.addEventListener('pointerdown', pointer);
  window.addEventListener('keydown', pointer);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener('blur', blur);
    window.removeEventListener('focus', focus);
    window.removeEventListener('pointerdown', pointer);
    window.removeEventListener('keydown', pointer);
    gamepadInput.reset();
  };
}
