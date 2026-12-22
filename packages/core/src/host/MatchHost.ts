import { RemotePlanBook } from '../bot/remote';
import { createIntervalClock, type Clock } from './clock';
import { HostedMatch, type HostedMatchCheckpoint, type MeasureSection } from './HostedMatch';
import type { MainToWorker, WorkerToMain } from './protocol';

export interface MatchHostPort {
  post(message: WorkerToMain): void;
}

export interface MatchHostOptions {
  /** Lets a server attribute bot and simulation time; browsers and tests omit it. */
  measure?: MeasureSection;
  /**
   * CPU seats steer toward placements a player's browser searched for (`botPlan` messages) instead
   * of searching on this thread. Online shards set it; a browser running its own match never does.
   */
  remoteBotPlans?: boolean;
}

/**
 * Drives a Match on a fixed clock and speaks the worker protocol. Kept free of any
 * worker globals so it can be exercised directly in tests.
 */
export class MatchHost {
  private readonly port: MatchHostPort;
  private readonly clock: Clock;
  private readonly options: MatchHostOptions;
  private active: HostedMatch | null = null;
  private clockRun = 0;
  private disposed = false;

  constructor(port: MatchHostPort, clock: Clock = createIntervalClock(), options: MatchHostOptions = {}) {
    this.port = port;
    this.clock = clock;
    this.options = options;
  }

  handle(message: MainToWorker): void {
    if (this.disposed) return;

    switch (message.type) {
      case 'start':
        this.start(message);
        break;
      case 'input':
        this.active?.enqueue(message.playerId, message.actions);
        break;
      case 'botPlan':
        this.active?.acceptBotPlan(message.playerId, message.plan);
        break;
      case 'presence':
        this.active?.setConnected(message.playerId, message.connected);
        break;
      case 'substitute':
        this.active?.setSubstitute(message.playerId, message.active);
        break;
      case 'stopRecording':
        this.active?.stopRecording();
        break;
      case 'latency':
        this.active?.setPing(message.playerId, message.ping);
        break;
      case 'pause':
        this.stopClock();
        this.port.post({ type: 'paused', paused: true });
        break;
      case 'resume':
        this.resume();
        break;
      case 'pulse':
        this.clock.pulse?.();
        break;
      case 'dispose':
        this.dispose();
        break;
    }
  }

  checkpoint(): HostedMatchCheckpoint {
    const active = this.active;
    if (!active) throw new Error('There is no hosted match to checkpoint');
    this.stopClock();
    const serialized = JSON.stringify(active.checkpoint());
    if (!serialized) throw new Error('Unable to serialize hosted checkpoint');
    return JSON.parse(serialized);
  }

  restore(checkpoint: HostedMatchCheckpoint): void {
    if (this.disposed || this.active || this.clock.running) {
      throw new Error('A hosted checkpoint can only be restored into a fresh host');
    }
    const active = HostedMatch.restore(checkpoint, this.options.measure, this.planBook());
    this.active = active;
    const clockRun = this.clockRun;
    this.port.post({ type: 'snapshot', snapshot: active.openingSnapshot, events: [] });
    if (this.active === active && this.clockRun === clockRun && !this.clock.running) {
      this.port.post({ type: 'paused', paused: true });
    }
  }

  private start(message: Extract<MainToWorker, { type: 'start' }>): void {
    this.releaseActive();

    const active = new HostedMatch(
      message.config, message.recordMaxTicks, message.recordMaxFrames, this.options.measure, this.planBook(),
    );
    this.active = active;
    const clockRun = this.clockRun;
    this.port.post({ type: 'snapshot', snapshot: active.openingSnapshot, events: [] });
    if (!this.owns(active, clockRun)) return;
    this.startClock(active);
  }

  /** Plans belong to one match: a fresh book per start or restore. */
  private planBook(): RemotePlanBook | undefined {
    return this.options.remoteBotPlans ? new RemotePlanBook() : undefined;
  }

  private resume(): void {
    const active = this.active;
    if (active && !active.finished && !this.clock.running) {
      this.startClock(active);
    }
    this.port.post({ type: 'paused', paused: false });
  }

  private startClock(active: HostedMatch): void {
    const clockRun = ++this.clockRun;
    this.clock.start(() => {
      if (!this.owns(active, clockRun)) return;

      const result = active.advance();
      if (!result) return;

      // Ahead of the snapshot that announces the end, so a listener reacting to that
      // frame already has the replay rather than racing the message behind it.
      if (result.replay) {
        this.port.post({ type: 'replay', replay: result.replay });
        if (!this.owns(active, clockRun)) return;
      }
      if (result.replayUnavailable) {
        this.port.post({ type: 'replayUnavailable', matchId: result.snapshot.matchId, reason: result.replayUnavailable });
        if (!this.owns(active, clockRun)) return;
      }
      this.port.post({ type: 'snapshot', snapshot: result.snapshot, events: result.events });
      if (!this.owns(active, clockRun)) return;

      if (result.snapshot.finished) this.stopClock();
    });
  }

  private owns(active: HostedMatch, clockRun: number): boolean {
    return active === this.active && clockRun === this.clockRun;
  }

  private stopClock(): void {
    this.clockRun++;
    this.clock.stop();
  }

  private releaseActive(): void {
    this.stopClock();
    this.active?.dispose();
    this.active = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseActive();
  }
}
