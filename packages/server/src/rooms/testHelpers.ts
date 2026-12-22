import { expect, onTestFinished, vi } from 'vitest';
import type { Clock } from '@neonfall/core/host';
import { NETWORK_PROTOCOL_VERSION, type ClientMessage, type RoomVisibility, type ServerMessage } from '@neonfall/core/net';
import { createRng, nextU32 } from '@neonfall/core/engine/rng';
import { BotRunnerSession } from '@neonfall/core/net/botRunner';
import { SnapshotFollower } from '@neonfall/core/net/snapshotDelta';
import type { MatchSnapshot } from '@neonfall/core/game';
import { Connection } from '../net/Connection';
import { BroadcastPort, startMatch } from '../net/startMatch';
import type { CompletedRoomRound, Room } from './Room';
import { RoomRegistry } from './RoomRegistry';

export function readyPlayers(room: Room): void {
  for (const player of room.state().players) {
    if (!player.spectator && !player.bot && player.connected) {
      expect(room.setReady(player.id, true, room.lobbyRevision)).toBe(true);
    }
  }
}

/** Turns a member's snapshot deltas back into the full snapshot messages its page would rebuild. */
export function snapshotRebuilder(): (message: ServerMessage) => ServerMessage | null {
  const follower = new SnapshotFollower();
  return (message) => {
    if (message.type === 'snapshot') follower.full(message.snapshot);
    if (message.type !== 'snapshotDelta') return message;
    const snapshot = follower.delta(message.delta);
    return snapshot ? { type: 'snapshot', snapshot, events: message.events } : null;
  };
}

/** The latest snapshot a member could rebuild from everything it received. */
export function latestSnapshot(received: readonly ServerMessage[]): MatchSnapshot | undefined {
  const rebuild = snapshotRebuilder();
  let latest: MatchSnapshot | undefined;
  for (const message of received) {
    const rebuilt = rebuild(message);
    if (rebuilt?.type === 'snapshot') latest = rebuilt.snapshot;
  }
  return latest;
}

export function manualClock(): Clock & { tick: (times: number) => void; staleTick: () => void } {
  let onTick: (() => void) | null = null;
  let previous: (() => void) | null = null;
  return {
    get running() { return onTick !== null; },
    start(handler) { onTick = handler; previous = handler; },
    stop() { onTick = null; },
    tick(times) {
      for (let index = 0; index < times; index++) onTick?.();
    },
    staleTick() { previous?.(); },
  };
}

export function roomHarness(
  visibility: RoomVisibility = 'private',
  { randomInt = () => 7 }: { randomInt?: (bound: number) => number } = {},
) {
  let counter = 0;
  let now = 1000;
  const registry = new RoomRegistry({
    shardId: 0,
    randomInt,
    token: () => `token-${counter++}`,
    now: () => now,
  });
  const room = registry.create(visibility);
  onTestFinished(() => registry.delete(room.code));
  const connect = (onMessage?: (message: ServerMessage) => void) => {
    const received: ServerMessage[] = [];
    const rebuild = snapshotRebuilder();
    // Inert until the client offers to run bots; the room assigns CPU seats only to such a page.
    const runner = botRunner((message) => connection.handle(message));
    const connection: Connection = new Connection({ registry, now: () => now }, (raw) => {
      // Deltas are recorded as the full snapshots a page would rebuild from them.
      const message = rebuild(raw);
      if (!message) return;
      received.push(message);
      runner.receive(message);
      onMessage?.(message);
    });
    const last = <T extends ServerMessage['type']>(type: T) =>
      [...received].reverse().find((message) => message.type === type) as
        Extract<ServerMessage, { type: T }> | undefined;
    return {
      connection, received, last,
      send: (message: ClientMessage) => connection.handle(message),
      member: () => room.memberByToken(last('joined')!.resumeToken)!,
      runBots: (available = true) => connection.handle({ type: 'botRunner', available }),
    };
  };
  const open = (nickname: string, resumeToken?: string, clientId?: string) => {
    const client = connect();
    client.send({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname,
      ...(resumeToken === undefined ? {} : { resumeToken }),
      ...(clientId === undefined ? {} : { clientId }),
    });
    expect(client.last('joined')).toBeDefined();
    return client;
  };
  return { room, registry, open, connect, advance: (milliseconds: number) => { now += milliseconds; }, getNow: () => now };
}

function seededRandom(seed: number): () => number {
  const rng = createRng(seed);
  return () => nextU32(rng) / 0x100000000;
}

/**
 * A member's page acting as the room's bot runner: it plans every assigned CPU seat from the
 * messages it receives and answers synchronously through `deliver`, as a browser would after a delay.
 */
export function botRunner(deliver: (message: ClientMessage) => void, seed = 1) {
  const session = new BotRunnerSession(seededRandom(seed));
  const rebuild = snapshotRebuilder();
  const receive = (raw: ServerMessage) => {
    const message = rebuild(raw);
    if (!message) return;
    if (message.type === 'started') session.start(message.config);
    const replies = message.type === 'botAssignment' ? session.assign(message.matchId, message.seats)
      : message.type === 'snapshot' ? session.snapshot(message.snapshot)
        : message.type === 'tacticsState' ? session.tactics(message.state) : [];
    for (const reply of replies) deliver(reply);
  };
  return { session, receive };
}

export function beginRound(room: Room, onFinished?: (round: CompletedRoomRound) => void) {
  const clock = manualClock();
  readyPlayers(room);
  const owner = room.state().players.find((player) => player.host)!;
  expect(startMatch(room, owner.id, room.lobbyRevision, clock, onFinished)).toBe(true);
  return clock;
}

/** The port is server-only; these fixtures test round delivery. */
export function finishThroughPort(room: Room) {
  const snapshot = room.matchSnapshot!;
  expect(snapshot).not.toBeNull();
  snapshot.tick++;
  snapshot.finished = true;
  snapshot.outcome.finished = true;
  const ended = vi.fn<(round: CompletedRoomRound) => void>();
  const port = new BroadcastPort(room, snapshot.matchId, ended);
  port.post({ type: 'snapshot', snapshot, events: [] });
  expect(ended).toHaveBeenCalledTimes(1);
  return { snapshot, port, ended, round: ended.mock.calls[0]![0] };
}
