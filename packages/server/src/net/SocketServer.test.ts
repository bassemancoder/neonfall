import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { randomInt, randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { LOBBY_HOST_GRACE_MS, NETWORK_PROTOCOL_VERSION, PING_INTERVAL_MS, type ServerMessage } from '@neonfall/core/net';
import { MAX_CLIENT_MESSAGE_BYTES } from '@neonfall/core/net/wireCodec';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { manualClock, readyPlayers } from '../rooms/testHelpers';
import { Connection } from './Connection';
import { startMatch } from './startMatch';
import { DEFAULT_SOCKET_LIMITS, SocketServer, socketLimitsFromEnvironment, type SocketLimits } from './SocketServer';
import { decodeServerFrame, encodeClientFrame } from './transport';

const MALFORMED_FRAME = Buffer.from([0xff, 0xff, 0xff]);

async function harness(limits: Partial<SocketLimits> = {}, trustProxy = false, admission?: () => boolean) {
  let now = 0;
  const registry = new RoomRegistry({ shardId: 0, randomInt, token: randomUUID, now: () => now });
  const server = createServer((_request, response) => { response.writeHead(200); response.end('healthy'); });
  const connection = vi.fn(() => ({ registry }));
  const sockets = new SocketServer(server, { allowedOrigins: ['https://game.test'], trustProxy, now: () => now,
    limits, ...(admission ? { admission } : {}), connection });
  const clients: WebSocket[] = [];
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}`;
  onTestFinished(async () => {
    for (const client of clients) client.terminate();
    sockets.dispose();
    for (const room of rooms) registry.delete(room.code);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const rooms = [registry.create()];
  const open = async (headers: Record<string, string> = { origin: 'https://game.test' }) => {
    const received: ServerMessage[] = [];
    const socket = new WebSocket(url, { headers });
    clients.push(socket);
    socket.on('message', (raw) => received.push(decodeServerFrame(raw) as ServerMessage));
    const status = await new Promise<number>((resolve, reject) => {
      socket.once('open', () => resolve(101));
      socket.on('error', reject);
      socket.once('unexpected-response', (request, response) => {
        response.resume();
        response.once('end', () => {
          resolve(response.statusCode!);
          request.destroy();
          socket.terminate();
        });
      });
    });
    return { socket, status, received };
  };
  const join = async (client: Awaited<ReturnType<typeof open>>) => {
    const message = once(client.socket, 'message');
    client.socket.send(encodeClientFrame({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: rooms[0].code, nickname: 'Anon-10012' }));
    await message;
    expect(client.received[0]?.type).toBe('joined');
  };
  return { registry, room: rooms[0], sockets, open, join, connection, url, advance: (elapsed: number) => { now += elapsed; } };
}

afterEach(() => vi.restoreAllMocks());

describe('bounded WebSocket admission', () => {
  it('rejects upgrades while ownership is warming or in handoff, without reserving a client', async () => {
    let accepting = false;
    const setup = await harness({}, false, () => accepting);
    expect((await setup.open()).status).toBe(503);
    expect(setup.sockets.size).toBe(0);
    expect(setup.connection).not.toHaveBeenCalled();
    accepting = true;
    expect((await setup.open()).status).toBe(101);
    expect(setup.sockets.size).toBe(1);
  });

  it('rejects missing and foreign origins before creating a connection', async () => {
    const setup = await harness();
    expect((await setup.open({})).status).toBe(403);
    expect((await setup.open({ origin: 'https://other.test' })).status).toBe(403);
    expect(setup.connection).not.toHaveBeenCalled();
    expect(setup.sockets.size).toBe(0);
  });

  it('enforces per-IP concurrency despite forged forwarding headers and releases a slot exactly once', async () => {
    const setup = await harness({ maxConnectionsPerIp: 1 });
    const first = await setup.open({ origin: 'https://game.test', 'x-forwarded-for': '203.0.113.1' });
    expect(first.status).toBe(101);
    expect((await setup.open({ origin: 'https://game.test', 'x-forwarded-for': '203.0.113.2' })).status).toBe(429);
    const closed = once(first.socket, 'close');
    first.socket.close();
    await closed;
    await vi.waitFor(() => expect(setup.sockets.size).toBe(0));
    expect((await setup.open()).status).toBe(101);
    expect(setup.sockets.size).toBe(1);
  });

  it('rate limits handshake churn even when previous sockets are closed', async () => {
    const setup = await harness({ upgradeBurst: 1 });
    const first = await setup.open();
    const closed = once(first.socket, 'close');
    first.socket.close();
    await closed;
    expect((await setup.open()).status).toBe(429);
    setup.advance(1000);
    expect((await setup.open()).status).toBe(101);
  });

  it('releases a rejected upgrade reservation without creating a membership', async () => {
    const setup = await harness({ maxConnections: 1 });
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(setup.url.replace('ws:', 'http:'), { headers: {
        origin: 'https://game.test', connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-version': '13', 'sec-websocket-key': 'invalid',
      } }, (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
        response.once('error', reject);
      }).once('error', reject);
    });
    expect(status).toBe(400);
    await vi.waitFor(() => expect(setup.sockets.size).toBe(0));
    expect(setup.connection).not.toHaveBeenCalled();
    expect((await setup.open()).status).toBe(101);
  });

  it('bounds total sockets across trusted addresses', async () => {
    const setup = await harness({ maxConnections: 2 }, true);
    for (const suffix of [1, 2]) {
      expect((await setup.open({ origin: 'https://game.test', 'x-forwarded-for': `1.1.1.1, 203.0.113.${suffix}` })).status).toBe(101);
    }
    expect((await setup.open({ origin: 'https://game.test', 'x-forwarded-for': '203.0.113.3' })).status).toBe(503);
    expect(setup.connection).toHaveBeenCalledTimes(2);
    expect(setup.sockets.size).toBe(2);
  });

  it('expires an unjoined socket without extending its deadline on malformed messages', async () => {
    const setup = await harness();
    const client = await setup.open();
    client.socket.send(MALFORMED_FRAME);
    setup.advance(DEFAULT_SOCKET_LIMITS.joinTimeoutMs - 1);
    setup.sockets.sweep();
    expect(setup.sockets.size).toBe(1);
    const closed = once(client.socket, 'close');
    setup.advance(1);
    setup.sockets.sweep();
    await closed;
    expect(setup.sockets.size).toBe(0);
  });

  it('terminates an unresponsive joined socket and cleans its membership', async () => {
    const setup = await harness();
    const client = await setup.open();
    await setup.join(client);
    setup.sockets.sweep();
    const closed = once(client.socket, 'close');
    setup.advance(DEFAULT_SOCKET_LIMITS.heartbeatTimeoutMs);
    setup.sockets.sweep();
    await closed;
    expect(setup.sockets.size).toBe(0);
    expect(setup.registry.get(setup.room.code)).toBe(setup.room);
    expect(setup.room.member('p1')).toMatchObject({ host: true, connected: false });
    setup.advance(LOBBY_HOST_GRACE_MS);
    setup.room.checkDeadlines();
    expect(setup.room.playerCount).toBe(0);
    expect(setup.registry.get(setup.room.code)).toBeUndefined();
  });

  it.each(['socket', 'heartbeat'] as const)('closes the lobby and notifies its peers when the host stays away after %s loss', async (departure) => {
    const setup = await harness();
    const host = await setup.open();
    const peer = await setup.open();
    await setup.join(host);
    await setup.join(peer);
    const before = peer.received.length;
    if (departure === 'socket') host.socket.close();
    else {
      setup.sockets.sweep();
      await vi.waitFor(() => expect(peer.received.some((message) => message.type === 'ping')).toBe(true));
      setup.advance(DEFAULT_SOCKET_LIMITS.heartbeatTimeoutMs - 1);
      const ping = peer.received.find((message) => message.type === 'ping')!;
      peer.socket.send(encodeClientFrame({ type: 'pong', id: ping.id }));
      await vi.waitFor(() => expect(setup.room.member('p2')?.ping).toBe(DEFAULT_SOCKET_LIMITS.heartbeatTimeoutMs - 1));
      setup.sockets.sweep();
      expect(setup.registry.get(setup.room.code)).toBe(setup.room);
      setup.advance(1);
      setup.sockets.sweep();
    }
    await vi.waitFor(() => expect(setup.room.member('p1')).toMatchObject({ host: true, connected: false }));
    expect(setup.registry.get(setup.room.code)).toBe(setup.room);
    setup.advance(LOBBY_HOST_GRACE_MS);
    setup.room.checkDeadlines();
    await vi.waitFor(() => expect(peer.received).toContainEqual({
      type: 'error', code: 'roomNotFound', message: 'The host left the lobby. This room is closed.',
    }));
    expect(setup.registry.get(setup.room.code)).toBeUndefined();
    expect(setup.room.state().players).toEqual([]);
    for (const message of peer.received.slice(before)) {
      if (message.type === 'room') {
        expect(message.room.players.filter((player) => player.host)).toMatchObject([{ id: 'p1' }]);
      }
    }
    const notice = peer.received.findIndex((message) => message.type === 'error');
    expect(peer.received.slice(notice + 1).some((message) => message.type === 'room')).toBe(false);
    const retry = await setup.open();
    retry.socket.send(encodeClientFrame({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION,
      code: setup.room.code, nickname: 'Anon-10020', resumeToken: host.received.find((message) => message.type === 'joined')!.resumeToken }));
    await vi.waitFor(() => expect(retry.received).toContainEqual({
      type: 'error', code: 'roomNotFound', message: 'No room with that code.',
    }));
    expect(retry.received.some((message) => message.type === 'joined')).toBe(false);
  });

  it('sweeps every second and closes an expired multiplayer socket before accepting its late pong', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const setup = await harness();
    expect(PING_INTERVAL_MS).toBe(1000);
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 1000);
    const owner = await setup.open();
    const absent = await setup.open();
    await setup.join(owner);
    await setup.join(absent);
    setup.room.configure('p1', { matchMode: 'coop', gameMode: 'marathon', extended: false, powers: false }, setup.room.lobbyRevision);
    readyPlayers(setup.room);
    const clock = manualClock();
    expect(startMatch(setup.room, 'p1', setup.room.lobbyRevision, clock)).toBe(true);
    clock.tick(3);
    setup.sockets.sweep();
    await vi.waitFor(() => expect([owner, absent].every((client) => client.received.some((message) => message.type === 'ping'))).toBe(true));
    const ping = (client: typeof owner) => client.received.find((message) => message.type === 'ping')!;
    setup.advance(4999);
    owner.socket.send(encodeClientFrame({ type: 'pong', id: ping(owner).id }));
    await vi.waitFor(() => expect(setup.room.member('p1')?.ping).toBe(4999));
    expect(setup.room.member('p2')?.connected).toBe(true);
    expect(setup.room.state().botAssisted).toBeUndefined();
    const closed = once(absent.socket, 'close');
    setup.advance(1);
    absent.socket.send(encodeClientFrame({ type: 'pong', id: ping(absent).id }));
    await closed;
    expect(setup.sockets.size).toBe(1);
    expect(setup.room.member('p2')?.connected).toBe(false);
    expect(setup.room.state().players.find((player) => player.id === 'p2'))
      .toMatchObject({ connected: false, substituteBot: { difficulty: 'normal' }, botAssisted: true });
    expect(setup.room.member('p2')?.ping).toBeNull();
    expect(setup.room.enqueue('p2', ['hardDrop'], setup.room.roundId!)).toBe(false);
    expect(setup.room.member('p1')?.connected).toBe(true);
  });

  it('counts malformed frames before parsing or dispatching subsequent messages', async () => {
    const setup = await harness({ maxMessagesPerSecond: 2 });
    const client = await setup.open();
    const handle = vi.spyOn(Connection.prototype, 'handle');
    const closed = once(client.socket, 'close');
    client.socket.send(MALFORMED_FRAME);
    client.socket.send(MALFORMED_FRAME);
    client.socket.send(encodeClientFrame({ type: 'leave' }));
    await closed;
    expect(handle).not.toHaveBeenCalled();
    expect(setup.sockets.size).toBe(0);
  });

  it('drops undecodable and oversized binary frames without dispatching them', async () => {
    const setup = await harness();
    const client = await setup.open();
    await setup.join(client);
    const handle = vi.spyOn(Connection.prototype, 'handle');
    client.socket.send(MALFORMED_FRAME);
    client.socket.send(deflateRawSync(Buffer.from(JSON.stringify({ type: 'pong', id: 1, padding: ' '.repeat(MAX_CLIENT_MESSAGE_BYTES) }))));
    const reply = once(client.socket, 'message');
    client.socket.send(encodeClientFrame({ type: 'unknown' }));
    await reply;
    expect(handle).toHaveBeenCalledExactlyOnceWith({ type: 'unknown' });
    expect(setup.sockets.size).toBe(1);
  });

  it('answers an outdated text-frame client in text and closes it', async () => {
    const setup = await harness();
    const client = await setup.open();
    const handle = vi.spyOn(Connection.prototype, 'handle');
    const reply = new Promise<{ data: string; binary: boolean }>((resolve) => {
      client.socket.removeAllListeners('message');
      client.socket.once('message', (raw, binary) => resolve({ data: String(raw), binary }));
    });
    const closed = once(client.socket, 'close');
    client.socket.send(JSON.stringify({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION - 1, code: setup.room.code, nickname: 'Anon-10021' }));
    expect(await reply).toEqual({ binary: false, data: JSON.stringify({
      type: 'error', code: 'versionMismatch', message: 'This client uses an incompatible network version. Reload to update.',
    }) });
    await closed;
    expect(handle).not.toHaveBeenCalled();
    expect(setup.room.playerCount).toBe(0);
  });

  it('counts input bytes independently of the frame-count limit', async () => {
    const setup = await harness({ maxBytesPerSecond: 32 });
    const client = await setup.open();
    const handle = vi.spyOn(Connection.prototype, 'handle');
    const closed = once(client.socket, 'close');
    client.socket.send(Buffer.alloc(33));
    await closed;
    expect(handle).not.toHaveBeenCalled();
  });

  it('refills the message budget for a healthy connection', async () => {
    const setup = await harness({ maxMessagesPerSecond: 1 });
    const client = await setup.open();
    for (let index = 0; index < 3; index++) {
      const reply = once(client.socket, 'message');
      client.socket.send(encodeClientFrame({ type: 'unknown' }));
      await reply;
      setup.advance(1000);
    }
    expect(setup.sockets.size).toBe(1);
  });

  it.each(['ping', 'pong'] as const)('includes protocol %s frames in the ingress budget', async (frame) => {
    const setup = await harness({ maxMessagesPerSecond: 2 });
    const client = await setup.open();
    const reply = once(client.socket, 'pong');
    client.socket.ping('valid');
    await reply;
    const closed = once(client.socket, 'close');
    client.socket[frame]('more');
    client.socket[frame]('too many');
    await closed;
    expect(setup.sockets.size).toBe(0);
  });

  it('bounds incomplete fragmented messages even when the fragments are empty', async () => {
    const setup = await harness();
    const client = await setup.open();
    const closed = once(client.socket, 'close');
    for (let index = 0; index < 129; index++) client.socket.send('', { fin: false });
    await closed;
    expect(setup.sockets.size).toBe(0);
  });

  it('keeps a four-player match and HTTP responsive while rejecting excess clients', async () => {
    const setup = await harness({ maxConnections: 4 });
    const players: Array<Awaited<ReturnType<typeof setup.open>>> = [];
    for (let index = 0; index < 4; index++) {
      const player = await setup.open();
      expect(player.status).toBe(101);
      await setup.join(player);
      players.push(player);
    }
    readyPlayers(setup.room);
    expect(startMatch(setup.room, 'p1', setup.room.lobbyRevision)).toBe(true);
    expect((await setup.open()).status).toBe(503);
    expect(await (await fetch(setup.url.replace('ws:', 'http:') + '/health')).text()).toBe('healthy');
    await vi.waitFor(() => expect(players.every((player) => player.received.some((message) =>
      (message.type === 'snapshot' && message.snapshot.tick > 0) || (message.type === 'snapshotDelta' && message.delta.tick > 0)))).toBe(true));
  });

  it('loads positive integer limits and rejects invalid environment configuration', () => {
    expect(socketLimitsFromEnvironment({})).toEqual(DEFAULT_SOCKET_LIMITS);
    expect(socketLimitsFromEnvironment({ WS_MAX_CONNECTIONS: '12' }).maxConnections).toBe(12);
    for (const value of ['0', '-1', '1.5', 'invalid', 'Infinity', '']) {
      expect(() => socketLimitsFromEnvironment({ WS_MAX_BUFFERED_BYTES: value })).toThrow('WS_MAX_BUFFERED_BYTES');
    }
  });
});