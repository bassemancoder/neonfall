import { describe, expect, it } from 'vitest';
import type { Clock } from '@neonfall/core/host';
import { NETWORK_PROTOCOL_VERSION, type ClientMessage, type RoomState, type ServerMessage } from '@neonfall/core/net';
import { Connection } from './Connection';
import { startMatch } from './startMatch';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { latestSnapshot, readyPlayers } from '../rooms/testHelpers';

function manualClock(): Clock & { tick: (times: number) => void } {
  let onTick: (() => void) | null = null;
  return {
    get running() {
      return onTick !== null;
    },
    start(handler) {
      onTick = handler;
    },
    stop() {
      onTick = null;
    },
    tick(times) {
      for (let i = 0; i < times; i++) onTick?.();
    },
  };
}

function harness() {
  let counter = 0;
  let clock = 1000;

  const registry = new RoomRegistry({
    shardId: 0,
    randomInt: (bound) => (counter * 7 + 3) % bound,
    token: () => `token-${counter++}`,
    now: () => clock,
  });

  const open = () => {
    const received: ServerMessage[] = [];
    const connection = new Connection({ registry, now: () => clock }, (message) =>
      received.push(message),
    );

    return {
      connection,
      received,
      send: (message: ClientMessage) => connection.handle(message),
      lastPingId: () => {
        const ping = [...received].reverse().find((message) => message.type === 'ping');
        return ping?.type === 'ping' ? ping.id : null;
      },
      roster: () =>
        [...received]
          .reverse()
          .map((message) =>
            message.type === 'room' || message.type === 'joined'
              ? (message as { room: RoomState }).room
              : null,
          )
          .find((room): room is RoomState => room !== null),
    };
  };

  return {
    registry,
    open,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('measuring latency', () => {
  it('reports the round trip of a pong back on the roster', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });

    alice.connection.heartbeat();
    const id = alice.lastPingId();
    expect(id).not.toBeNull();

    h.advance(42);
    alice.send({ type: 'pong', id: id as number });

    expect(room.member('p1')?.ping).toBe(42);
  });

  it('ignores a pong that does not answer the outstanding ping', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });

    alice.connection.heartbeat();
    h.advance(20);
    alice.send({ type: 'pong', id: 999 });

    expect(room.member('p1')?.ping).toBeNull();
  });

  it('starts with no reading and does not ping a connection without a seat', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    expect(room.member('p1')?.ping).toBeNull();

    const stranger = h.open();
    stranger.connection.heartbeat();
    expect(stranger.lastPingId()).toBeNull();
  });

  it('publishes the roster again so other players see the change', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });

    alice.connection.heartbeat();
    h.advance(30);
    // Past the publish throttle, so this exchange reaches everyone.
    h.advance(4000);
    alice.send({ type: 'pong', id: alice.lastPingId() as number });

    expect(alice.roster()?.players[0]?.ping).toBe(4030);
  });

  it('carries latency into a running match', () => {
    const h = harness();
    const room = h.registry.create();
    const received: ServerMessage[] = [];
    room.join('Anon-10005', (message) => received.push(message));
    room.join('Bob', () => {});

    const clock = manualClock();
    readyPlayers(room);
    startMatch(room, 'p1', room.lobbyRevision, clock);

    room.setPing('p2', 17);
    clock.tick(3);

    const snapshot = latestSnapshot(received);
    if (!snapshot) throw new Error('no snapshot');

    const pings = snapshot.boards.flatMap((board) =>
      board.players.map((player) => [player.name, player.ping ?? null] as const),
    );
    expect(pings).toContainEqual(['Bob', 17]);
    expect(pings).toContainEqual(['Anon-10005', null]);
    room.dispose();
  });
});
