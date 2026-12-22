import type { BoardEvents, MatchSnapshot } from '@neonfall/core/game';
import {
  MatchHost,
  createIntervalClock,
  type Clock,
  type MatchHostPort,
  type WorkerToMain,
} from '@neonfall/core/host';
import { MAX_REPLAY_FRAMES, SNAPSHOT_EVERY_TICKS } from '@neonfall/core/net';
import type { CompletedRoomRound, Room, RoomCheckpoint } from '../rooms/Room';
import { measureBlocking } from '../blocking';

/** Shard hosts never search for bot placements: the room's bot runner browser sends them. */
const SERVER_HOST = { measure: measureBlocking, remoteBotPlans: true } as const;

/** Merges the events of several simulation ticks into one broadcast. */
export function mergeEvents(batches: BoardEvents[][]): BoardEvents[] {
  const byBoard = new Map<string, BoardEvents>();

  for (const batch of batches) {
    for (const entry of batch) {
      const existing = byBoard.get(entry.boardId);
      if (existing) existing.events = [...existing.events, ...entry.events];
      else byBoard.set(entry.boardId, { boardId: entry.boardId, events: [...entry.events] });
    }
  }

  return [...byBoard.values()];
}

/** Keeps only the first `count` next pieces of every pilot, so clients never receive the deeper deal. */
export function limitPreview(snapshot: MatchSnapshot, count: number): MatchSnapshot {
  return {
    ...snapshot,
    boards: snapshot.boards.map((board) => ({
      ...board,
      pilots: board.pilots.map((pilot) => pilot.next.length > count ? { ...pilot, next: pilot.next.slice(0, count) } : pilot),
    })),
  };
}

/**
 * Sits between the match and the room's sockets. The simulation runs at 60Hz but only
 * every few ticks are sent, so bandwidth stays sane while the clients interpolate.
 */
export class BroadcastPort implements MatchHostPort {
  private room: Room | null;
  private readonly matchId: string;
  private onEnded: ((round: CompletedRoomRound) => void) | null;
  private pending: BoardEvents[][] = [];

  constructor(room: Room, matchId: string, onEnded: (round: CompletedRoomRound) => void, pending: BoardEvents[][] = []) {
    this.room = room;
    this.matchId = matchId;
    this.onEnded = onEnded;
    this.pending = structuredClone(pending);
  }

  post(message: WorkerToMain): void {
    const room = this.room;
    if (room && message.type === 'replay') {
      room.acceptReplay(this.matchId, message.replay);
      return;
    }
    if (!room || message.type !== 'snapshot') return;
    const limit = room.previewLimit;
    const snapshot = limit === null ? message.snapshot : limitPreview(message.snapshot, limit);
    if (!room.acceptSnapshot(this.matchId, snapshot)) return;

    this.pending.push(message.events);

    // Keyed off the simulation's own tick, so the opening tick-0 snapshot cannot
    // offset the cadence and every client sees the same frames.
    const finished = snapshot.finished;
    if (snapshot.tick % SNAPSHOT_EVERY_TICKS !== 0 && !finished) return;

    const events = mergeEvents(this.pending);
    this.pending = [];

    if (finished) {
      const onEnded = this.onEnded;
      const round = measureBlocking('roundFinish', () => room.finishRound(this.matchId, snapshot));
      if (!round) return;
      measureBlocking('roomBroadcast', () => {
        room.broadcast({ type: 'snapshot', snapshot: round.snapshot, events });
        if (room.roundId === this.matchId) {
          room.broadcast({ type: 'ended', matchId: this.matchId });
        }
        if (room.roundId === this.matchId) {
          room.broadcast({ type: 'room', room: room.state() });
        }
      });
      this.dispose();
      onEnded?.(round);
    } else {
      measureBlocking('roomBroadcast', () => room.broadcastSnapshot(snapshot, events));
    }
  }

  dispose(): void {
    this.room = null;
    this.onEnded = null;
    this.pending = [];
  }

  checkpoint(): BoardEvents[][] {
    return structuredClone(this.pending);
  }
}

function roomClock(room: Room, clock: Clock = createIntervalClock()): Clock {
  return {
    get running() { return clock.running; },
    start(onTick) { clock.start(() => { if (!room.maintenance && !room.startHeld) onTick(); }); },
    stop() { clock.stop(); },
  };
}

export function startMatch(
  room: Room,
  playerId: string,
  lobbyRevision: number,
  clock?: Clock,
  onFinished?: (round: CompletedRoomRound) => void,
): boolean {
  if (!room.canStart(playerId, lobbyRevision)) return false;
  const config = room.buildConfig();
  const port = new BroadcastPort(room, config.matchId, (round) => {
    try {
      onFinished?.(round);
    } catch {
      // A leaderboard that cannot be written must not take the match down with it.
    }
  });
  const host = new MatchHost(port, roomClock(room, clock), SERVER_HOST);

  if (!room.start(playerId, host, config, lobbyRevision, () => port.dispose(), () => port.checkpoint())) {
    host.handle({ type: 'dispose' });
    port.dispose();
    return false;
  }

  const started = room.runningMatch();
  if (started) room.broadcast(started);
  room.syncBotRunner();
  if (room.isActiveRound(config.matchId)) host.handle({ type: 'start', config: room.matchConfig!,
    ...(room.recordMaxTicks !== undefined ? { recordMaxTicks: room.recordMaxTicks, recordMaxFrames: MAX_REPLAY_FRAMES } : {}),
  });
  return true;
}

/** Starts the next game of a coordinator-owned tournament series; returns its match id. */
export function startTournamentGame(
  room: Room,
  clock?: Clock,
  onFinished?: (round: CompletedRoomRound) => void,
  holdMs = 0,
): string | null {
  const config = room.buildTournamentConfig();
  const port = new BroadcastPort(room, config.matchId, (round) => {
    try {
      onFinished?.(round);
    } catch {
      // Bracket bookkeeping must never take the room down with it.
    }
  });
  const host = new MatchHost(port, roomClock(room, clock), SERVER_HOST);
  if (!room.startTournamentGame(host, config, () => port.dispose(), () => port.checkpoint(), holdMs)) {
    host.handle({ type: 'dispose' });
    port.dispose();
    return null;
  }
  const started = room.runningMatch();
  if (started) room.broadcast(started);
  room.broadcast({ type: 'room', room: room.state() });
  if (room.isActiveRound(config.matchId)) host.handle({ type: 'start', config: room.matchConfig!,
    ...(room.recordMaxTicks !== undefined ? { recordMaxTicks: room.recordMaxTicks, recordMaxFrames: MAX_REPLAY_FRAMES } : {}),
  });
  return config.matchId;
}

/** Starts one game of a party series in its managed room; returns its match id. */
export function startPartyGame(
  room: Room,
  absentTakeoverMs: number,
  clock?: Clock,
  onFinished?: (round: CompletedRoomRound) => void,
  seed?: number,
): string | null {
  const config = room.buildPartyConfig(seed);
  const port = new BroadcastPort(room, config.matchId, (round) => {
    try {
      onFinished?.(round);
    } catch {
      // Party bookkeeping must never take the room down with it.
    }
  });
  const host = new MatchHost(port, roomClock(room, clock), SERVER_HOST);
  if (!room.startPartyGame(host, config, () => port.dispose(), () => port.checkpoint())) {
    host.handle({ type: 'dispose' });
    port.dispose();
    return null;
  }
  const started = room.runningMatch();
  if (started) room.broadcast(started);
  if (room.isActiveRound(config.matchId)) host.handle({ type: 'start', config: room.matchConfig! });
  room.markAbsentPartySeats(absentTakeoverMs);
  room.broadcast({ type: 'room', room: room.state() });
  return config.matchId;
}

/** Restores a frozen room runtime without replaying start or replacing its saved board. */
export function restoreRoomRuntime(
  room: Room,
  checkpoint: RoomCheckpoint,
  clock?: Clock,
  onFinished?: (round: CompletedRoomRound) => void,
): void {
  const roundCheckpoint = checkpoint.round;
  if (!roundCheckpoint || roundCheckpoint.state !== 'playing') {
    room.restoreRounds(checkpoint, null);
    return;
  }
  if (!roundCheckpoint.hosted) throw new Error('An active room checkpoint has no hosted match state.');
  const port = new BroadcastPort(room, roundCheckpoint.config.matchId, (round) => {
    try {
      onFinished?.(round);
    } catch {
      // A leaderboard that cannot be written must not take the match down with it.
    }
  }, roundCheckpoint.pendingEvents);
  const host = new MatchHost(port, roomClock(room, clock), SERVER_HOST);
  room.restoreRounds(checkpoint, host, () => port.dispose(), () => port.checkpoint());
  host.restore(roundCheckpoint.hosted);
}
