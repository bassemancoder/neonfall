import type { InputAction } from '@neonfall/core/engine/actions';
import { createMatch, type BoardEvents, type MatchConfig, type MatchSnapshot, type PlayerId } from '@neonfall/core/game';
import { TICK_MS } from '@neonfall/core/host';
import { ControlUsage, type ControlType } from '@neonfall/core/net';
import { KeyboardRouter } from './keyboard/KeyboardRouter';
import { TouchControls, type TouchControlGeometry } from './touch/TouchControls';
import { gamepadInput, menuAction } from './gamepad/GamepadInput';
import type { InputSettings } from './settings';

interface MatchInputOptions {
  canvas: HTMLCanvasElement;
  config: MatchConfig;
  settings: InputSettings;
  canPause: boolean;
  snapshotIntervalMs: number;
  canPlay: () => boolean;
  send: (playerId: PlayerId, action: InputAction, controlType: ControlType) => void;
  onControl?: (action: 'pause' | 'restart') => void;
  onIdentifying: (players: PlayerId[]) => void;
  touchGeometry?: () => TouchControlGeometry;
}

/** Input ownership for one match: seats, held controls, gestures and attribution. */
export class MatchInput {
  readonly touchControls: TouchControls;
  private readonly options: MatchInputOptions;
  private readonly keyboard: KeyboardRouter | null;
  private readonly primaryPlayerId: PlayerId;
  private readonly seated: boolean;
  private readonly maxRepeatTicks: number;
  private readonly usage = new ControlUsage();
  private readonly playerUsage = new Map<PlayerId, ControlUsage>();
  private readonly teamUsage = new Map<PlayerId, ControlUsage>();
  private readonly identifying = new Set<PlayerId>();
  private padOff: (() => void) | null = null;
  private repeatTick: number | null = null;
  private receivedAt = 0;
  private delivering: number | null = null;
  private enabled = true;
  private disposed = false;

  constructor(options: MatchInputOptions) {
    this.options = options;
    this.maxRepeatTicks = Math.max(1, Math.round(options.snapshotIntervalMs / TICK_MS));
    const players = createMatch(options.config).players.filter((player) => player.local && !player.bot);
    this.primaryPlayerId = players[0]?.id ?? 'p1';
    this.seated = players.length > 0;
    for (const player of players) this.playerUsage.set(player.id, new ControlUsage());
    if (options.config.matchMode === 'teamWar') for (const board of options.config.boards) {
      const usage = new ControlUsage();
      for (const player of board.players) this.teamUsage.set(player.id, usage);
    }
    this.touchControls = new TouchControls(
      options.canvas, options.settings,
      (action, controlType) => this.emit(action, undefined, controlType),
      () => ({
        ...options.touchGeometry?.(),
        allowTilt: options.config.blockGeometry === 'projected3d',
      }),
    );
    this.keyboard = !this.seated && !options.canPause ? null : new KeyboardRouter({
      players: players.map((player) => ({ playerId: player.id, seat: options.canPause ? player.seat : 0 })),
      emit: (playerId, action, controlType) => this.emit(action, playerId, controlType),
      control: (action) => { if (!this.disposed) options.onControl?.(action); },
      local: (playerId, _action, down) => this.setIdentifying(playerId, down),
      settings: options.settings,
      ticksBeforePress: () => this.ticksBeforePress(),
    });
    this.keyboard?.attach(window);
    this.bindPad();
  }

  get controlType(): ControlType {
    return this.usage.controlType;
  }

  controlTypeFor(playerId: PlayerId, team = false): ControlType {
    return (team ? this.teamUsage : this.playerUsage).get(playerId)?.controlType ?? 'unknown';
  }

  get identifyingPlayers(): PlayerId[] {
    return [...this.identifying];
  }

  emit(action: InputAction, playerId: PlayerId = this.primaryPlayerId, controlType: ControlType = 'unknown'): void {
    if (this.disposed || !this.seated || !this.enabled || !this.options.canPlay()) return;
    this.usage.record(action, controlType);
    this.playerUsage.get(playerId)?.record(action, controlType);
    this.teamUsage.get(playerId)?.record(action, controlType);
    this.options.send(playerId, action, controlType);
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.repeatTick = null;
    if (!enabled) {
      this.touchControls.cancelGesture();
      this.keyboard?.detach();
      this.padOff?.();
      this.padOff = null;
    } else {
      this.keyboard?.attach(window);
      this.bindPad();
    }
    this.enabled = enabled;
  }

  configure(settings: InputSettings): void {
    if (this.disposed) return;
    this.touchControls.configure(settings);
    this.keyboard?.configure(settings);
  }

  releaseAll(): void {
    if (this.disposed) return;
    this.repeatTick = null;
    this.touchControls.cancelGesture();
    this.keyboard?.releaseAll();
  }

  receive(snapshot: MatchSnapshot, events: readonly BoardEvents[]): void {
    if (this.disposed) return;
    const repeatTicks = this.repeatTick === null ? 0
      : Math.min(this.maxRepeatTicks, Math.max(0, snapshot.tick - this.repeatTick));
    // A duplicate or older snapshot carries no new ticks, so it must not restart the press credit.
    if (this.repeatTick === null || snapshot.tick > this.repeatTick) this.receivedAt = performance.now();
    this.repeatTick = Math.max(this.repeatTick ?? snapshot.tick, snapshot.tick);
    const spawned = new Set<PlayerId>();
    for (const entry of events) {
      for (const event of entry.events) {
        if (event.kind === 'spawn' && event.playerId) spawned.add(event.playerId);
      }
    }
    for (const playerId of spawned) this.keyboard?.beginPiece(playerId);
    if (!snapshot.finished && this.seated && this.enabled && this.options.canPlay()) {
      this.delivering = repeatTicks;
      try {
        gamepadInput.pollCurrent();
      } finally {
        this.delivering = null;
      }
      // Repeats advance with elapsed simulation ticks, never with render frames.
      this.keyboard?.tick(repeatTicks);
    }
    for (const playerId of spawned) this.keyboard?.reassertSoftDrop(playerId);
    if (snapshot.finished) this.touchControls.setEnabled(false);
    else if (spawned.has(this.primaryPlayerId)) this.touchControls.rebaseGesture();
  }

  /** The share of the next snapshot's ticks that ran before now, so held moves count from the press. */
  private ticksBeforePress(): number {
    // A press polled while a snapshot is delivered happened after all of that snapshot's ticks.
    if (this.delivering !== null) return this.delivering;
    if (this.repeatTick === null) return 0;
    return Math.min(this.maxRepeatTicks, Math.max(0, (performance.now() - this.receivedAt) / TICK_MS));
  }

  private setIdentifying(playerId: PlayerId, down: boolean): void {
    if (this.disposed) return;
    const changed = down ? !this.identifying.has(playerId) : this.identifying.delete(playerId);
    if (down) this.identifying.add(playerId);
    if (changed) this.options.onIdentifying(this.identifyingPlayers);
  }

  private bindPad(): void {
    this.padOff = gamepadInput.subscribe({
      priority: 0,
      filter: (pads, codes) => this.keyboard?.filterGamepadCodes(pads, codes) ?? new Set(codes),
      systemBack: () => { if (!this.disposed) this.options.onControl?.('pause'); },
      press: (code) => {
        if (this.disposed) return;
        if (menuAction(code) === 'menu') {
          gamepadInput.reset();
          this.options.onControl?.('pause');
        } else this.keyboard?.press(code);
      },
      release: (code) => { if (!this.disposed) this.keyboard?.release(code); },
      cancel: () => { if (!this.disposed) this.keyboard?.releaseAll(); },
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.touchControls.dispose();
    this.keyboard?.detach();
    this.padOff?.();
    this.padOff = null;
  }
}
