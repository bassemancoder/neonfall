import { describe, expect, it } from 'vitest';
import { NETWORK_PROTOCOL_VERSION, shardOf, type ClientMessage, type RoomState, type ServerMessage } from '@neonfall/core/net';
import { Connection } from './Connection';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { readyPlayers } from '../rooms/testHelpers';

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
      received,
      send: (message: ClientMessage) => connection.handle(message),
      last: <T extends ServerMessage['type']>(type: T) =>
        [...received].reverse().find((message) => message.type === type) as
          | Extract<ServerMessage, { type: T }>
          | undefined,
      errors: () => received.filter((message) => message.type === 'error'),
      room: () =>
        (
          [...received]
            .reverse()
            .find(
              (message) => message.type === 'joined' || message.type === 'room',
            ) as unknown as { room: RoomState }
        ).room,
    };
  };

  return { registry, open, advance: (ms: number) => (clock += ms) };
}

const bots = (room: RoomState) => room.players.filter((player) => player.bot);

describe('CPU players in a room', () => {
  it('seats one when the host asks for it', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    alice.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });

    const seated = bots(alice.room());
    expect(seated).toHaveLength(1);
    expect(seated[0]?.bot?.difficulty).toBe('hard');
    expect(seated[0]?.id).toBe('p2');
    // Nothing is ever waiting on a CPU to say it is ready.
    expect(seated[0]?.ready).toBe(true);
    expect(seated[0]?.host).toBe(false);
  });

  it('refuses anyone but the host', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    const bob = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    bob.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });

    expect(bob.errors().map((error) => error.code)).toContain('notHost');
    expect(bots(bob.room())).toHaveLength(0);
  });

  it('rejects a difficulty it has never heard of', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    alice.send({ type: 'addBot', difficulty: 'godlike', lobbyRevision: room.lobbyRevision } as unknown as ClientMessage);

    expect(alice.errors().map((error) => error.code)).toContain('badRequest');
    expect(bots(alice.room())).toHaveLength(0);
  });

  it('counts CPUs against the six seats', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    for (let i = 0; i < 5; i++) alice.send({ type: 'addBot', difficulty: 'normal', lobbyRevision: room.lobbyRevision });

    expect(alice.room().players).toHaveLength(6);
    expect(bots(alice.room())).toHaveLength(5);
  });

  it('gives a seat back when a CPU is removed', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    alice.send({ type: 'addBot', difficulty: 'ace', lobbyRevision: room.lobbyRevision });
    alice.send({ type: 'removeBot', playerId: 'p2', lobbyRevision: room.lobbyRevision });

    expect(bots(alice.room())).toHaveLength(0);
    expect(alice.room().players).toHaveLength(1);
  });

  it('will not let a CPU be removed in place of a person', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    const bob = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    alice.send({ type: 'removeBot', playerId: 'p2', lobbyRevision: room.lobbyRevision });

    expect(alice.errors().map((error) => error.code)).toContain('badRequest');
    expect(alice.room().players).toHaveLength(2);
  });

  it('hands a CPU a board of its own once the match starts', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    alice.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });
    room.join('Watcher', () => {}, true);
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    const started = alice.last('started');
    const players = started?.config.boards.flatMap((board) => board.players) ?? [];
    expect(players).toHaveLength(2);
    expect(players.find((player) => player.id === 'p2')?.bot?.difficulty).toBe('hard');
    expect(players.find((player) => player.id === 'p1')?.bot).toBeUndefined();
    room.dispose();
  });

  it('puts the CPU on the seat it holds, not the one it joined in', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    const bob = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    alice.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    // Bob leaves p2 behind, so the next arrival takes it and the CPU keeps p3.
    bob.send({ type: 'leave' });
    const carol = h.open();
    carol.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10007' });
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    const players = alice.last('started')?.config.boards.flatMap((board) => board.players) ?? [];
    expect(players.find((player) => player.id === 'p3')?.bot?.difficulty).toBe('easy');
    expect(players.find((player) => player.id === 'p2')?.bot).toBeUndefined();
    room.dispose();
  });

  it('immediately closes a lobby rather than retaining its CPU when the host leaves', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    alice.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });
    alice.send({ type: 'leave' });

    expect(h.registry.get(room.code)).toBeUndefined();
    expect(room.state().players).toEqual([]);
    expect(h.registry.sweep()).toBe(0);
    expect(shardOf(room.code)).toBe(0);
  });

  it('passes the host role to a person rather than a CPU during a match', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    const bob = h.open();

    try {
      alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
      bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
      alice.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });
      readyPlayers(room);
      alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });
      expect(room.phase).toBe('playing');
      alice.send({ type: 'leave' });

      const host = bob.room().players.find((player) => player.host);
      expect(host?.name).toBe('Anon-10006');
      expect(h.registry.get(room.code)).toBe(room);
      expect(bots(bob.room())).toMatchObject([{ host: false, bot: { difficulty: 'hard' } }]);
    } finally {
      room.dispose();
    }
  });

  it('will not seat a CPU once the match is under way', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    alice.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });
    room.join('Watcher', () => {}, true);
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    alice.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });

    expect(alice.errors().map((error) => error.code)).toContain('roomStarted');
    expect(bots(alice.room())).toHaveLength(1);
    room.dispose();
  });
});
