import type { InputAction } from '@neonfall/core/engine/actions';
import { softDropTicks } from '@neonfall/core/engine/timing';
import { TICK_MS } from '@neonfall/core/host';
import { padCode, type PadSnapshot } from '@/input/gamepad/gamepad';
import { KeyboardRouter } from '@/input/keyboard/KeyboardRouter';
import type { InputSettings } from '@/input/settings';
import { ACTION_COMMANDS, type TacticsCommand } from './tacticsInput';

/** Tactics has no gravity, so soft drop steps at the speed it would fall at level 1. */
const SOFT_DROP_LEVEL = 1;
/** A stalled or hidden page never releases a burst of queued repeats, like the 20Hz online bound. */
const MAX_ADVANCE_TICKS = 3;

function padOf(code: string): number | null {
  const match = /^Pad(\d+):/.exec(code);
  return match ? Number(match[1]) : null;
}

/**
 * Player 1's keys and controller run through the same seat input as every other mode, auto
 * shift and stick steering included; time stands in for simulation ticks.
 */
export class TacticsControls {
  private readonly router: KeyboardRouter;
  private readonly run: (command: TacticsCommand) => void;
  private readonly now: () => number;
  private readonly padIndex: number;
  private activePad: number;
  private readonly softDropEvery: number;
  private readonly held = new Set<string>();
  private lastAdvance: number;
  private carry = 0;
  private softDropping = false;
  private softDropElapsed = 0;

  constructor(settings: InputSettings, run: (command: TacticsCommand) => void, now = () => performance.now()) {
    this.run = run;
    this.now = now;
    this.lastAdvance = now();
    this.padIndex = settings.padForSeat[0] ?? 0;
    this.activePad = this.padIndex;
    // At most a row a tick, however high the soft drop speed.
    this.softDropEvery = Math.max(1, softDropTicks(SOFT_DROP_LEVEL, settings.softDropMultiplier));
    this.router = new KeyboardRouter({
      players: [{ playerId: 'p1', seat: 0 }],
      emit: (_player, action) => this.action(action),
      control: (action) => { if (action === 'pause') run('menu'); },
      settings,
      ticksBeforePress: () => this.carry + Math.max(0, this.now() - this.lastAdvance) / TICK_MS,
    });
  }

  /** Something is held, so `advance` has repeats to deliver; otherwise no frame loop is needed. */
  get holding(): boolean {
    return this.held.size > 0;
  }

  private action(action: InputAction): void {
    if (action === 'softDropStart') {
      if (!this.softDropping) this.run('down');
      this.softDropping = true;
      this.softDropElapsed = 0;
      return;
    }
    if (action === 'softDropStop') {
      this.softDropping = false;
      return;
    }
    const command = ACTION_COMMANDS[action];
    if (command) this.run(command);
  }

  /** True when the code is one of the game's bindings. */
  press(code: string): boolean {
    // Idle time is not held time, so the first press is never credited with it.
    if (this.held.size === 0) {
      this.lastAdvance = this.now();
      this.carry = 0;
    }
    const claimed = this.router.press(code);
    if (claimed) this.held.add(code);
    return claimed;
  }

  release(code: string): void {
    this.held.delete(code);
    this.router.release(code);
  }

  releaseAll(): void {
    this.held.clear();
    this.router.releaseAll();
    this.softDropping = false;
    this.softDropElapsed = 0;
  }

  /** Each turn starts a fresh piece, so the stick must return to centre before it steers again. */
  beginTurn(): void {
    this.releaseAll();
    this.router.beginPiece('p1');
  }

  /**
   * Any controller may take a pass-the-phone turn, so one pad at a time answers as Player 1's:
   * it stays in charge until another pad presses something while it is idle.
   */
  filterPads(pads: readonly (PadSnapshot | null)[], codes: ReadonlySet<string>): Set<string> {
    const pressing = new Set<number>();
    for (const code of codes) {
      const index = padOf(code);
      if (index !== null) pressing.add(index);
    }
    if (!pressing.has(this.activePad)) {
      const next = pads.find((pad) => pad && pressing.has(pad.index));
      if (next) this.activePad = next.index;
    }
    const pad = pads.find((entry) => entry?.index === this.activePad) ?? null;
    const own = new Set<string>();
    if (pad) {
      for (const code of codes) {
        if (padOf(code) === pad.index) own.add(padCode(this.padIndex, code.slice(code.indexOf(':') + 1)));
      }
    }
    return this.router.filterGamepadCodes([pad && { ...pad, index: this.padIndex }], own);
  }

  /** Repeats held moves for the time since the last call, in whole simulation ticks. */
  advance(): void {
    const now = this.now();
    const elapsed = Math.min(MAX_ADVANCE_TICKS, this.carry + Math.max(0, now - this.lastAdvance) / TICK_MS);
    this.lastAdvance = now;
    // The epsilon keeps a whole tick of frame time from flooring to zero on rounding error.
    const ticks = Math.floor(elapsed + 1e-6);
    this.carry = Math.max(0, elapsed - ticks);
    if (ticks === 0) return;
    this.router.tick(ticks);
    if (!this.softDropping) return;
    this.softDropElapsed += ticks;
    while (this.softDropping && this.softDropElapsed >= this.softDropEvery) {
      this.softDropElapsed -= this.softDropEvery;
      this.run('down');
    }
  }
}
