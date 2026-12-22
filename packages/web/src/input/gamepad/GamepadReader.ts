import { padCodes, padTransitions, type PadSnapshot } from './gamepad';

export interface GamepadReaderOptions {
  press: (code: string) => void;
  release: (code: string) => void;
  /** Injectable so tests can drive pads without a browser or a controller. */
  read?: () => readonly (PadSnapshot | null)[];
}

function browserPads(): readonly (PadSnapshot | null)[] {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return [];
  return navigator.getGamepads() as unknown as readonly (PadSnapshot | null)[];
}

/**
 * The Gamepad API reports state, never events, so held state is diffed each frame into the
 * presses and releases the rest of the input stack already understands. A pad is silent
 * until one of its buttons is pressed: browsers withhold it until then, which is why seats
 * are claimed by pressing rather than assigned on connect.
 */
export class GamepadReader {
  private readonly options: GamepadReaderOptions;
  private readonly held = new Map<number, Set<string>>();

  constructor(options: GamepadReaderOptions) {
    this.options = options;
  }

  poll(): void {
    const pads = (this.options.read ?? browserPads)();
    const seen = new Set<number>();

    for (const pad of pads) {
      if (!pad) continue;
      seen.add(pad.index);

      const before = this.held.get(pad.index) ?? new Set<string>();
      const after = padCodes(pad);
      const { pressed, released } = padTransitions(before, after);

      for (const code of released) this.options.release(code);
      for (const code of pressed) this.options.press(code);

      this.held.set(pad.index, after);
    }

    // A pad pulled out mid-game would otherwise leave its last direction held down.
    for (const [index, codes] of this.held) {
      if (seen.has(index)) continue;
      for (const code of codes) this.options.release(code);
      this.held.delete(index);
    }
  }

  releaseAll(): void {
    for (const codes of this.held.values()) {
      for (const code of codes) this.options.release(code);
    }
    this.held.clear();
  }
}
