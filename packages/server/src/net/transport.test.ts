import { afterEach, describe, expect, it, vi } from 'vitest';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { Match, localMatchConfig } from '@neonfall/core/game';
import { decodeSnapshotCells } from '@neonfall/core/net';
import { decodeWireText, encodeWireText, MAX_CLIENT_MESSAGE_BYTES } from '@neonfall/core/net/wireCodec';
import { validateServerMessage } from '@neonfall/contract/validators';
import type { Clock } from '@neonfall/core/host';
import { NETWORK_PROTOCOL_VERSION, SNAPSHOT_EVERY_TICKS, type ServerMessage } from '@neonfall/core/net';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { finishThroughPort, readyPlayers } from '../rooms/testHelpers';
import { Connection } from './Connection';
import { startMatch } from './startMatch';
import { createSocketSender, decodeClientFrame, decodeServerFrame, encodeClientFrame, encodeServerMessage, MAX_BUFFERED_BYTES } from './transport';
import { traffic } from '../traffic';

function mockSocket(readyState: WebSocket['readyState'] = WebSocket.OPEN) {
  return {
    OPEN: WebSocket.OPEN,
    readyState,
    bufferedAmount: 0,
    terminate: vi.fn(),
    send: vi.fn<(payload: unknown, options?: unknown) => void>(),
  } satisfies Pick<WebSocket, 'readyState' | 'OPEN' | 'send' | 'bufferedAmount' | 'terminate'>;
}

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
      for (let index = 0; index < times; index++) onTick?.();
    },
  };
}

function harness() {
  let counter = 0;
  const registry = new RoomRegistry({
    shardId: 0,
    randomInt: () => 3,
    token: () => `token-${counter++}`,
    now: () => 1000,
  });
  const room = registry.create();

  const open = (nickname: string, resumeToken?: string) => {
    const socket = mockSocket();
    const send = createSocketSender(socket);
    const deliveries: Array<{ message: ServerMessage; encoded: Buffer | undefined }> = [];
    const connection = new Connection({ registry, now: () => 1000 }, (message, encoded) => {
      deliveries.push({ message, encoded });
      send(message, encoded);
    });
    connection.handle({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname, resumeToken });
    return {
      connection,
      socket,
      deliveries,
      clear() {
        deliveries.length = 0;
        socket.send.mockClear();
      },
    };
  };
  return { room, open, registry };
}

afterEach(() => vi.restoreAllMocks());

describe('compact wire encoding', () => {
  it.each([
    { matchMode: 'versus', playerCount: 2 },
    { matchMode: 'coop', playerCount: 6 },
    { matchMode: 'coop', playerCount: 6, extended: true },
    { matchMode: 'versusWar', playerCount: 6, powers: true },
    { matchMode: 'teamWar', playerCount: 4 },
  ] as const)('round-trips every byte and buffer offset in $matchMode ($playerCount players, wide=$extended)', (options) => {
    const original = new Match(localMatchConfig({ ...options, seed: 1, gameMode: 'marathon' })).snapshot();
    const snapshot = { ...original, boards: original.boards.map((board) => {
      const backing = new Uint8Array(board.cells.length + 11).fill(173);
      const cells = backing.subarray(5, 5 + board.cells.length);
      for (let index = 0; index < cells.length; index++) cells[index] = index % 256;
      return { ...board, cells };
    }) };
    const before = structuredClone(snapshot);
    const message: ServerMessage = { type: 'snapshot', snapshot, events: [] };
    const bytes = encodeServerMessage(message);
    const decoded: unknown = JSON.parse(inflateRawSync(bytes).toString('utf8'));
    expect(validateServerMessage(decoded)).toBe(true);
    if (!validateServerMessage(decoded) || decoded.type !== 'snapshot') throw new Error('Invalid encoded snapshot');
    for (const [index, board] of decoded.snapshot.boards.entries()) {
      expect(typeof board.cells).toBe('string');
      expect(board.cells).toHaveLength(Math.ceil(snapshot.boards[index].cells.length / 3) * 4);
      expect(decodeSnapshotCells(board.cells, board.dimensions)).toEqual(snapshot.boards[index].cells);
    }
    expect({ ...decoded, snapshot: { ...decoded.snapshot,
      boards: decoded.snapshot.boards.map((board) => ({ ...board, cells: decodeSnapshotCells(board.cells, board.dimensions) })),
    } }).toEqual(message);
    expect(snapshot).toEqual(before);
    for (const board of snapshot.boards) board.cells.fill(0);
    for (const [index, board] of decoded.snapshot.boards.entries()) {
      expect(decodeSnapshotCells(board.cells, board.dimensions)).toEqual(before.boards[index].cells);
    }
  });

  it('shares exact compressed bytes and sends binary frames', () => {
    const first = mockSocket();
    const second = mockSocket();
    const message: ServerMessage = { type: 'error', code: 'badRequest', message: '日本語 Français' };
    const bytes = encodeServerMessage(message);
    createSocketSender(first)(message, bytes);
    createSocketSender(second)(message, bytes);
    expect(first.send).toHaveBeenCalledWith(bytes, { binary: true });
    expect(second.send.mock.calls[0][0]).toBe(first.send.mock.calls[0][0]);
    expect(decodeServerFrame(bytes)).toEqual(message);
    expect(decodeWireText(bytes)).toBe(JSON.stringify(message));
    expect(bytes.toString('utf8')).not.toContain('badRequest');
  });

  it('reads browser-encoded client frames and refuses oversized or invalid ones', () => {
    const join = { type: 'join', nickname: 'Zoë', padding: 'x'.repeat(1000) };
    expect(JSON.parse(decodeClientFrame(Buffer.from(encodeWireText(JSON.stringify(join)))))).toEqual(join);
    expect(JSON.parse(decodeClientFrame(encodeClientFrame(join)))).toEqual(join);
    const exact = Buffer.from(' '.repeat(MAX_CLIENT_MESSAGE_BYTES));
    expect(decodeClientFrame(deflateRawSync(exact))).toHaveLength(MAX_CLIENT_MESSAGE_BYTES);
    expect(() => decodeClientFrame(deflateRawSync(Buffer.concat([exact, Buffer.from(' ')])))).toThrow();
    expect(() => decodeClientFrame(Buffer.from([0xff, 0xff, 0xff]))).toThrow();
  });
});

describe('shared broadcast encoding', () => {
  it.each([1, 11])('encodes 20 snapshots once each for %i connected recipients', (recipientCount) => {
    const { room, open } = harness();
    const clients = Array.from({ length: recipientCount }, (_, index) => open(`Anon-4${String(index + 1).padStart(4, '0')}`));
    const watcher = recipientCount === 1 ? room.join('Anon-10022', () => {}, true) : null;
    const clock = manualClock();
    readyPlayers(room);
    expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
    if (watcher) room.remove(watcher.id);
    expect(room.state().players.filter((player) => player.spectator)).toHaveLength(
      Math.max(0, recipientCount - 6),
    );
    for (const client of clients) client.clear();

    const stringify = vi.spyOn(JSON, 'stringify');
    clock.tick(20 * SNAPSHOT_EVERY_TICKS);
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();
    room.dispose();

    expect(encodingCount).toBe(20);
    const messages = clients[0]?.deliveries.map(({ message }) => message);
    if (!messages) throw new Error('no recipient');
    expect(messages.map((message) => message.type === 'snapshot' ? message.snapshot.tick
      : message.type === 'snapshotDelta' ? message.delta.tick : null))
      .toEqual(Array.from({ length: 20 }, (_, index) => (index + 1) * SNAPSHOT_EVERY_TICKS));
    const payloads = messages.map(encodeServerMessage);
    const shared = clients[0].deliveries.map(({ encoded }) => encoded!);
    for (const [index, payload] of payloads.entries()) expect(shared[index].equals(payload)).toBe(true);
    for (const client of clients) {
      expect(client.deliveries).toHaveLength(payloads.length);
      expect(client.socket.send.mock.calls).toHaveLength(payloads.length);
      for (const [index, message] of messages.entries()) {
        expect(client.deliveries[index].encoded).toBe(shared[index]);
        expect(client.deliveries[index]?.message).toBe(message);
        const sent = client.socket.send.mock.calls[index];
        expect(sent).toHaveLength(2);
        expect(sent[0]).toBe(shared[index]);
        expect(sent[1]).toEqual({ binary: true });
      }
    }
  });

  it('encodes again on every broadcast, including a reused and later mutated message', () => {
    const { room, open } = harness();
    const clients = [open('Anon-10005'), open('Anon-10006')];
    for (const client of clients) client.clear();
    const message: Extract<ServerMessage, { type: 'room' }> = { type: 'room', room: room.state() };
    const before = encodeServerMessage(message);

    const stringify = vi.spyOn(JSON, 'stringify');
    room.broadcast(message);
    room.broadcast(message);
    message.room.started = true;
    room.broadcast(message);
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    const after = encodeServerMessage(message);
    expect(encodingCount).toBe(3);
    expect(after).not.toEqual(before);
    for (const client of clients) {
      expect(client.socket.send.mock.calls).toEqual([[before, { binary: true }], [before, { binary: true }], [after, { binary: true }]]);
      expect(client.deliveries.map(({ encoded }) => encoded)).toEqual([before, before, after]);
    }
  });

  it('keeps a personalized join before the shared roster and does not send it to others', () => {
    const { open } = harness();
    const alice = open('Anon-10005');
    alice.clear();

    const stringify = vi.spyOn(JSON, 'stringify');
    const bob = open('Anon-10006');
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(2);
    expect(alice.deliveries.map(({ message }) => message.type)).toEqual(['room']);
    expect(bob.deliveries.map(({ message }) => message.type)).toEqual(['joined', 'room']);
    expect(bob.deliveries[0]?.encoded).toBeUndefined();
    expect(bob.deliveries[0]?.message).toMatchObject({ type: 'joined', playerId: 'p2' });
    expect(bob.socket.send.mock.calls).toEqual(
      bob.deliveries.map(({ message }) => [encodeServerMessage(message), { binary: true }]),
    );
    expect(alice.socket.send.mock.calls[0]).toEqual(bob.socket.send.mock.calls[1]);
  });

  it('preserves shared and individual message order at every recipient', () => {
    const { room, open } = harness();
    const alice = open('Anon-10005');
    const bob = open('Anon-10006');
    alice.clear();
    bob.clear();
    const first: ServerMessage = { type: 'room', room: room.state() };
    const last: ServerMessage = { type: 'ended', matchId: 'completed-round' };

    const stringify = vi.spyOn(JSON, 'stringify');
    room.broadcast(first);
    alice.connection.heartbeat();
    bob.connection.handle(null);
    room.broadcast(last);
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(4);
    const ping: ServerMessage = { type: 'ping', id: 1 };
    const error: ServerMessage = {
      type: 'error', code: 'badRequest', message: 'Unrecognised message.',
    };
    expect(alice.socket.send.mock.calls).toEqual(
      [first, ping, last].map((message) => [encodeServerMessage(message), { binary: true }]),
    );
    expect(bob.socket.send.mock.calls).toEqual(
      [first, error, last].map((message) => [encodeServerMessage(message), { binary: true }]),
    );
    for (const client of [alice, bob]) {
      expect(client.deliveries.map(({ encoded }) => encoded)).toEqual([
        encodeServerMessage(first), undefined, encodeServerMessage(last),
      ]);
    }
  });

  it('does not encode for an empty room or when closing a lobby with only bots remaining', () => {
    const { room } = harness();
    const stringify = vi.spyOn(JSON, 'stringify');
    room.broadcast({ type: 'room', room: room.state() });
    const owner = room.join('Host', () => {});
    room.addBot(owner.id, { difficulty: 'normal' }, room.lobbyRevision);
    room.disconnect(owner.id, undefined, true);
    room.broadcast({ type: 'room', room: room.state() });
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(0);
    expect(room.hasConnection).toBe(false);
    expect(room.state().players).toHaveLength(0);
  });

  it('does not encode for a completed room with only bots', () => {
    const { room } = harness();
    const owner = room.join('Host', () => {});
    const watcher = room.join('Anon-10022', () => {}, true);
    room.addBot(owner.id, { difficulty: 'normal' }, room.lobbyRevision);
    readyPlayers(room);
    expect(startMatch(room, owner.id, room.lobbyRevision, manualClock())).toBe(true);
    finishThroughPort(room);
    room.remove(watcher.id);
    room.remove(owner.id);
    const stringify = vi.spyOn(JSON, 'stringify');
    room.broadcast({ type: 'room', room: room.state() });
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(0);
    expect(room.hasConnection).toBe(false);
    expect(room.state().players).toHaveLength(1);
    expect(room.state().players[0]?.bot).toBeDefined();
    room.dispose();
  });

  it('skips disconnected seats and shares encoding when a spectator keeps the round recoverable', () => {
    const { room, open } = harness();
    const alice = open('Anon-10005');
    const bob = open('Anon-10006');
    const resumeToken = room.member('p1')?.resumeToken;
    if (!resumeToken) throw new Error('no resume token');
    const clock = manualClock();
    readyPlayers(room);
    startMatch(room, 'p1', room.lobbyRevision, clock);
    const watcher = open('Anon-10022');
    expect(room.state().players.find((player) => player.name === 'Anon-10022')?.spectator).toBe(true);
    alice.connection.close();
    bob.connection.close();
    alice.clear();
    bob.clear();
    watcher.clear();

    const disconnectedStringify = vi.spyOn(JSON, 'stringify');
    clock.tick(20 * SNAPSHOT_EVERY_TICKS);
    const disconnectedEncodingCount = disconnectedStringify.mock.calls.length;
    disconnectedStringify.mockRestore();
    expect(disconnectedEncodingCount).toBe(20);
    expect(watcher.deliveries).toHaveLength(20);
    expect(room.hasConnection).toBe(true);
    expect(room.playerCount).toBe(2);

    const resumed = open('Anon-10005', resumeToken);
    resumed.clear();
    watcher.clear();
    const resumedStringify = vi.spyOn(JSON, 'stringify');
    clock.tick(SNAPSHOT_EVERY_TICKS);
    const resumedEncodingCount = resumedStringify.mock.calls.length;
    resumedStringify.mockRestore();
    room.dispose();

    expect(resumedEncodingCount).toBe(1);
    expect(alice.socket.send).not.toHaveBeenCalled();
    expect(bob.socket.send).not.toHaveBeenCalled();
    expect(resumed.deliveries).toHaveLength(1);
    expect(resumed.deliveries[0]?.message.type).toBe('snapshot');
    expect(resumed.socket.send.mock.calls).toEqual(
      resumed.deliveries.map(({ message }) => [encodeServerMessage(message), { binary: true }]),
    );
    expect(resumed.deliveries[0]?.encoded).toBe(resumed.socket.send.mock.calls[0]?.[0]);
    expect(watcher.deliveries).toHaveLength(1);
    expect(watcher.deliveries[0]?.message).toBe(resumed.deliveries[0]?.message);
    expect(watcher.socket.send.mock.calls).toEqual(resumed.socket.send.mock.calls);
  });

  it('stops the clock and encoding when the last human leaves an active multiplayer room', () => {
    const { room, open, registry } = harness();
    const alice = open('Anon-10005');
    const bob = open('Anon-10006');
    const resumeToken = room.member('p1')!.resumeToken;
    const clock = manualClock();
    readyPlayers(room);
    expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
    alice.connection.close();
    bob.connection.close();
    alice.clear();
    bob.clear();

    const stringify = vi.spyOn(JSON, 'stringify');
    clock.tick(20 * SNAPSHOT_EVERY_TICKS);
    room.broadcast({ type: 'room', room: room.state() });
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(0);
    expect(clock.running).toBe(false);
    expect(room.hasConnection).toBe(false);
    expect(room.playerCount).toBe(0);
    expect(registry.get(room.code)).toBeUndefined();
    expect(alice.socket.send).not.toHaveBeenCalled();
    expect(bob.socket.send).not.toHaveBeenCalled();
    const resumed = open('Anon-10005', resumeToken);
    expect(resumed.deliveries).toHaveLength(1);
    expect(resumed.deliveries[0]?.message).toMatchObject({ type: 'error', code: 'roomNotFound' });
    resumed.connection.close();
  });
});

describe('socket transport', () => {
  it('terminates a slow recipient once while other recipients still receive broadcasts', () => {
    const { room, open } = harness();
    const slow = open('Anon-10023');
    const healthy = open('Anon-10024');
    slow.clear();
    healthy.clear();
    slow.socket.bufferedAmount = MAX_BUFFERED_BYTES;
    const message: ServerMessage = { type: 'ping', id: 1 };

    room.broadcast(message);
    room.broadcast(message);

    expect(slow.socket.terminate).toHaveBeenCalledTimes(1);
    expect(slow.socket.send).not.toHaveBeenCalled();
    expect(healthy.socket.terminate).not.toHaveBeenCalled();
    expect(healthy.socket.send).toHaveBeenCalledTimes(2);
  });

  it('counts the next payload in compressed bytes and allows exactly the buffer limit', () => {
    const socket = mockSocket();
    const message: ServerMessage = { type: 'error', code: 'badRequest', message: '\u0080' };
    const payload = encodeServerMessage(message);
    const send = createSocketSender(socket, payload.byteLength + 1);
    socket.bufferedAmount = 1;
    send(message, payload);
    expect(socket.send).toHaveBeenCalledWith(payload, { binary: true });
    expect(socket.terminate).not.toHaveBeenCalled();

    socket.bufferedAmount = 2;
    traffic.drain();
    send(message, payload);
    send(message, payload);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(traffic.drain()).toEqual({ 'socket backpressure': 1 });
  });

  it('encodes individual sends afresh without changing their JSON bytes', () => {
    const socket = mockSocket();
    const send = createSocketSender(socket);
    const message: Extract<ServerMessage, { type: 'error' }> = {
      type: 'error', code: 'badRequest', message: 'Quotes " \\ \n \u96ea \ud800',
    };
    const first = encodeServerMessage(message);
    const stringify = vi.spyOn(JSON, 'stringify');
    send(message);
    message.message = 'A later message';
    send(message);
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(2);
    expect(socket.send.mock.calls).toEqual([[first, { binary: true }], [encodeServerMessage(message), { binary: true }]]);
  });

  it('passes an already encoded payload directly to the socket without encoding again', () => {
    const socket = mockSocket();
    const send = createSocketSender(socket);
    const message: ServerMessage = { type: 'ping', id: 7 };
    const encoded = encodeServerMessage(message);
    const stringify = vi.spyOn(JSON, 'stringify');
    send(message, encoded);
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(0);
    expect(socket.send.mock.calls).toEqual([[encoded, { binary: true }]]);
  });

  it.each([WebSocket.CONNECTING, WebSocket.CLOSING, WebSocket.CLOSED])(
    'does not send or encode for a socket in state %i',
    (readyState) => {
      const socket = mockSocket(readyState);
      const send = createSocketSender(socket);
      const message: ServerMessage = { type: 'ping', id: 7 };
      const encoded = encodeServerMessage(message);
      const stringify = vi.spyOn(JSON, 'stringify');
      send(message);
      send(message, encoded);
      const encodingCount = stringify.mock.calls.length;
      stringify.mockRestore();

      expect(encodingCount).toBe(0);
      expect(socket.send).not.toHaveBeenCalled();
    },
  );

  it('does not swallow socket send failures', () => {
    const socket = mockSocket();
    const failure = new Error('socket write failed');
    socket.send.mockImplementation(() => {
      throw failure;
    });
    const send = createSocketSender(socket);
    expect(() => send({ type: 'ping', id: 7 })).toThrow(failure);
  });
});
