import type { InputAction } from '@neonfall/core/engine/actions';
import type { MatchConfig, PlayerId } from '@neonfall/core/game';
import type { ControlType } from '@neonfall/core/net';
import type { RemoteSession } from '../net/RemoteSession';
import type { MatchSource, MatchSourceHandlers } from './MatchSource';

/**
 * Feeds the controller from a server-run match. Input goes up, snapshots come down, and
 * nothing is simulated here: the server is the only authority.
 */
export class RemoteMatchClient implements MatchSource {
  readonly canPause = false;
  readonly snapshotIntervalMs: number;

  private readonly session: RemoteSession;
  private readonly matchId: string;
  private readonly unsubscribe: () => void;
  private outbox: InputAction[] = [];
  private outboxControlTypes: ControlType[] = [];
  private flushScheduled = false;
  private disposed = false;

  constructor(session: RemoteSession, matchId: string, snapshotHz: number, handlers: MatchSourceHandlers) {
    this.session = session;
    this.matchId = matchId;
    this.snapshotIntervalMs = 1000 / Math.max(1, snapshotHz);
    this.unsubscribe = session.setSnapshotHandler(handlers.onSnapshot, matchId);
  }

  start(_config: MatchConfig): void {
    // The server decides when a match begins.
  }

  pause(): void {
    // An online room cannot be paused by one player.
  }

  resume(): void {
    // Nothing to resume; the match never stopped.
  }

  /** The server knows which seat this socket owns, so the id never goes on the wire. */
  send(_playerId: PlayerId, action: InputAction, controlType: ControlType = 'unknown'): void {
    if (this.disposed) return;
    this.outbox.push(action);
    this.outboxControlTypes.push(controlType);
    if (this.flushScheduled) return;

    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      const actions = this.outbox;
      const controlTypes = this.outboxControlTypes;
      this.outbox = [];
      this.outboxControlTypes = [];
      if (!this.disposed) this.session.sendInput(actions, this.matchId, controlTypes);
    });
  }

  /** An online result is written by the server that ran it; no client replay is involved. */
  takeReplay(): null {
    return null;
  }

  dispose(): void {
    this.disposed = true;
    this.outbox = [];
    this.outboxControlTypes = [];
    this.unsubscribe();
  }
}
