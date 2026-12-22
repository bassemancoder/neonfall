import type { InputAction } from '@neonfall/core/engine/actions';
import { isRecordableGameMode } from '@neonfall/core/engine/modes/capabilities';
import type {
  BoardEvents,
  MatchConfig,
  MatchReplay,
  MatchSnapshot,
  PlayerId,
} from '@neonfall/core/game';
import { TICK_MS, type MatchWorkerMessage, type ReplayPurpose, type ReplaySpeed, type WorkerToMain } from '@neonfall/core/host';
import type { ReplaySource } from './MatchSource';

export interface MatchClientHandlers {
  onSnapshot: (snapshot: MatchSnapshot, events: readonly BoardEvents[]) => void;
  onError: (error: Error) => void;
  onPaused?: (paused: boolean) => void;
  onReplaySeeked?: (snapshot: MatchSnapshot) => void;
  onReplayUnavailable?: (matchId: string, reason: 'limit') => void;
  onReady?: () => void;
}

export const MATCH_START_TIMEOUT_MS = 15_000;

/** Main-thread handle to the worker that owns the match. */
export class MatchClient implements ReplaySource {
  readonly canPause = true;
  readonly snapshotIntervalMs = TICK_MS;

  private worker: Worker;
  private handlers: MatchClientHandlers;
  private outbox = new Map<PlayerId, InputAction[]>();
  private flushScheduled = false;
  private replay: MatchReplay | null = null;
  private replayMode = false;
  private replayAllowed = true;
  private seekRequestId = 0;
  private pendingSeek: number | null = null;
  private startTimeout: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(handlers: MatchClientHandlers) {
    this.handlers = handlers;
    this.worker = new Worker(new URL('./matchWorker.ts', import.meta.url), { type: 'module' });
    this.worker.addEventListener('message', this.onMessage);
    this.worker.addEventListener('error', this.onError);
    this.worker.addEventListener('messageerror', this.onMessageError);
    if (import.meta.env.NEONFALL_E2E_CONTROL) window.__neonfallE2E?.connect(this.worker);
  }

  private onMessage = (event: MessageEvent<WorkerToMain>): void => {
    if (this.disposed) return;
    const message = event.data;
    switch (message.type) {
      case 'snapshot':
        if (this.pendingSeek !== null) return;
        this.clearStartTimeout();
        this.handlers.onSnapshot(message.snapshot, message.events);
        break;
      case 'replaySeeked':
        if (!this.replayMode || message.requestId !== this.pendingSeek) return;
        this.pendingSeek = null;
        this.handlers.onReplaySeeked?.(message.snapshot);
        break;
      case 'paused':
        if (this.pendingSeek !== null && !message.paused) return;
        this.handlers.onPaused?.(message.paused);
        break;
      case 'ready':
        this.handlers.onReady?.();
        break;
      case 'replay':
        if (!this.replayMode && this.replayAllowed && isRecordableGameMode(message.replay.config.gameMode)) this.replay = message.replay;
        break;
      case 'replayUnavailable':
        if (!this.replayMode && this.replayAllowed) this.handlers.onReplayUnavailable?.(message.matchId, message.reason);
        break;
    }
  };

  private post(message: MatchWorkerMessage): void {
    if (this.disposed) return;
    this.worker.postMessage(message);
    if (import.meta.env.NEONFALL_E2E_CONTROL) window.__neonfallE2E?.posted(this.worker, message);
  }

  start(config: MatchConfig, recordMaxTicks?: number, recordMaxFrames?: number): void {
    this.replayMode = false;
    this.replayAllowed = isRecordableGameMode(config.gameMode);
    this.pendingSeek = null;
    this.replay = null;
    this.armStartTimeout();
    this.post({
      type: 'start',
      config,
      ...(!this.replayAllowed || recordMaxTicks === undefined ? {} : { recordMaxTicks }),
      ...(!this.replayAllowed || recordMaxFrames === undefined ? {} : { recordMaxFrames }),
    });
  }

  startReplay(replay: MatchReplay, speed: ReplaySpeed, purpose: ReplayPurpose = 'public'): void {
    if (!isRecordableGameMode(replay.config.gameMode)) throw new Error('This game mode does not support replays.');
    this.replayMode = true;
    this.pendingSeek = null;
    this.replay = null;
    this.outbox.clear();
    this.armStartTimeout();
    this.post({ type: 'startReplay', replay, speed, ...(purpose === 'local' ? { purpose } : {}) });
  }

  setReplaySpeed(speed: ReplaySpeed): void {
    if (this.replayMode) this.post({ type: 'replaySpeed', speed });
  }

  seekReplay(tick: number): void {
    if (this.disposed || !this.replayMode || !Number.isSafeInteger(tick)) return;
    const requestId = ++this.seekRequestId;
    this.pendingSeek = requestId;
    this.post({ type: 'replaySeek', tick, requestId });
  }

  private armStartTimeout(): void {
    this.clearStartTimeout();
    if (this.disposed) return;
    this.startTimeout = setTimeout(
      () => this.fail(new Error('The game worker did not send its opening state in time.')),
      MATCH_START_TIMEOUT_MS,
    );
  }

  private clearStartTimeout(): void {
    if (this.startTimeout !== null) clearTimeout(this.startTimeout);
    this.startTimeout = null;
  }

  private onError = (event: ErrorEvent): void => {
    this.fail(new Error(event.message || 'The game worker could not load or stopped unexpectedly.'));
  };

  private onMessageError = (): void => {
    this.fail(new Error('The game worker sent a state that could not be read.'));
  };

  private fail(error: Error): void {
    if (this.disposed) return;
    this.dispose();
    this.handlers.onError(error);
  }

  takeReplay(): MatchReplay | null {
    const replay = this.replay;
    this.replay = null;
    return replay;
  }

  pause(): void {
    this.post({ type: 'pause' });
  }

  resume(): void {
    this.post({ type: 'resume' });
  }

  /** Bypasses the E2E message log: one per frame would flood it, and a pulse carries no state. */
  pulse(): void {
    if (!this.disposed && !this.replayMode) this.worker.postMessage({ type: 'pulse' } satisfies MatchWorkerMessage);
  }

  /** Batches within a synchronous burst so an auto-shift slide costs one message. */
  send(playerId: PlayerId, action: InputAction): void {
    if (this.disposed || this.replayMode) return;
    const queued = this.outbox.get(playerId);
    if (queued) queued.push(action);
    else this.outbox.set(playerId, [action]);

    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => this.flush());
  }

  private flush(): void {
    this.flushScheduled = false;
    for (const [playerId, actions] of this.outbox) {
      if (actions.length > 0) this.post({ type: 'input', playerId, actions });
    }
    this.outbox.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.post({ type: 'dispose' });
    this.disposed = true;
    this.clearStartTimeout();
    this.outbox.clear();
    this.replay = null;
    this.worker.removeEventListener('message', this.onMessage);
    this.worker.removeEventListener('error', this.onError);
    this.worker.removeEventListener('messageerror', this.onMessageError);
    this.worker.terminate();
  }
}
