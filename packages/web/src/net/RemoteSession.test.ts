import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Match, soloMatchConfig, versusMatchConfig, type MatchConfig, type MatchSnapshot } from '@neonfall/core/game';
import { diffSnapshot } from '@neonfall/core/net/snapshotDelta';
import { NETWORK_PROTOCOL_VERSION, type RoomLeaderboardEligibility, type RoomState, type ServerMessage } from '@neonfall/core/net';
import { RemoteSession, type RemoteSessionHandlers } from './RemoteSession';
import { getConnectivity, setConnectivity } from './connectivity';
import { AccountIdentity, accountStore } from './account';
import { RemoteMatchClient } from '../worker/RemoteMatchClient';
import { RecordingPlaybackSource } from '../worker/RecordingPlayback';
import { getRoomResume, ROOM_RESUME_MAX_AGE_MS, saveRoomResume } from './roomResume';

const shardUrlFor = vi.hoisted(() => vi.fn());
vi.mock('./shards', () => ({
  resolveRoomEndpoint: (...args: unknown[]) => shardUrlFor(...args),
  RoomResolutionConflictError: class RoomResolutionConflictError extends Error {},
}));
// Frames stay JSON text here so assertions read them directly; wireCodec.test.ts covers the real codec.
vi.mock('@neonfall/core/net/wireCodec', () => ({
  encodeWireText: (text: string) => text,
  decodeWireFrame: (data: unknown) => String(data),
}));

const endpoint = (url: string) => ({ url });

beforeEach(() => {
  const values = new Map([['neonfall.v1', JSON.stringify({ playerId: 'test-private-id' })]]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
  vi.stubGlobal('navigator', { locks: {
    request: (_name: string, _options: LockOptions, callback: () => unknown) => Promise.resolve(callback()),
  } });
});

afterEach(() => {
  setConnectivity('offline', '');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function session(handlers: Partial<RemoteSessionHandlers> = {}) {
  return new RemoteSession({
    onRoom: vi.fn(),
    onStarted: vi.fn(),
    onSnapshot: vi.fn(),
    onEnded: vi.fn(),
    onError: vi.fn(),
    onConnectionChange: vi.fn(),
    ...handlers,
  });
}

const socketReadiness = new WeakMap<object, Set<() => void>>();

function fakeSockets() {
  const sockets: FakeSocket[] = [];
  const listeners = new Set<() => void>();
  socketReadiness.set(sockets, listeners);
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn(() => {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    });
    readonly url: string;
    constructor(url: string) {
      super();
      this.url = url;
      sockets.push(this);
      for (const listener of [...listeners]) listener();
    }
  }
  vi.stubGlobal('WebSocket', FakeSocket);
  return sockets;
}

async function waitForSocket<T>(sockets: T[], index = 0): Promise<T> {
  if (sockets[index]) return sockets[index]!;
  const listeners = socketReadiness.get(sockets);
  if (!listeners) throw new Error('Socket readiness requires the socket fixture');
  return new Promise((resolve) => {
    const created = () => {
      if (!sockets[index]) return;
      listeners.delete(created);
      resolve(sockets[index]!);
    };
    listeners.add(created);
  });
}

function wireRoom(): RoomState {
  return {
    code: 'ABCDEF', visibility: 'private', name: null, matchMode: 'versus', gameMode: 'marathon',
    extended: false, powers: false, started: false, phase: 'lobby', roundId: null, lobbyRevision: 1,
    maxPlayers: 6, maxSpectators: 5,
    players: [{ id: 'p1', name: 'Ada', connected: true, ready: false, host: true, spectator: false, ping: null }],
  };
}

async function openRemote(handlers: Partial<RemoteSessionHandlers> = {}) {
  setConnectivity('online', 'AdaGuest');
  const sockets = fakeSockets();
  shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
  const remote = session(handlers);
  remote.join('ABCDEF', 'Ada');
  const socket = await waitForSocket(sockets);
  socket.dispatchEvent(new Event('open'));
  return { remote, socket };
}

function sendData(socket: EventTarget, data: string): void {
  socket.dispatchEvent(new MessageEvent('message', { data }));
}

function wireJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item instanceof Uint8Array
    ? btoa(String.fromCharCode(...item)) : item);
}

function joinedMessage(room: unknown = wireRoom()) {
  return {
    type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
    minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: 'resume-token', room,
  };
}

describe('socket permission', () => {
  it('retains the initial attempt limit with jittered reconnects', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    setConnectivity('online', 'AdaGuest');
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const onTerminated = vi.fn();
    const remote = session({ onTerminated });
    remote.join('ABCDEF', 'Ada');
    await waitForSocket(sockets);
    for (const delay of [250, 500, 1_000]) {
      sockets.at(-1)!.close();
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(sockets).toHaveLength(4);
    sockets.at(-1)!.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(4);
    expect(onTerminated).toHaveBeenCalledTimes(1);
  });

  it('drops a socket the room shard never admits, retrying the same owner within the attempt limit', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    setConnectivity('online', 'AdaGuest');
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://s2.example.test'));
    const onTerminated = vi.fn();
    const remote = session({ onTerminated });
    remote.join('CBCDEF', 'Ada');
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
    expect(sockets.every((socket) => socket.url === 'wss://s2.example.test')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(4);
    expect(onTerminated).toHaveBeenCalledOnce();
  });

  it('keeps an admitted socket open past the join deadline', async () => {
    vi.useFakeTimers();
    setConnectivity('online', 'AdaGuest');
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const remote = session();
    remote.join('ABCDEF', 'Ada');
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: 'private-resume',
      room: { code: 'ABCDEF', visibility: 'private', name: null, gameMode: 'marathon', matchMode: 'versus',
        extended: false, powers: false, started: false, phase: 'lobby', roundId: null, lobbyRevision: 1,
        maxPlayers: 6, maxSpectators: 5, players: [] },
    }) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].close).not.toHaveBeenCalled();
    remote.dispose();
  });

  it.each(['player', 'spectator'] as const)('freezes explicit %s admission across reconnect attempts', async (role) => {
    vi.useFakeTimers();
    setConnectivity('online', 'AdaGuest');
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const remote = session();
    remote.join('ABCDEF', 'Ada', role);
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[0].send.mock.calls[0][0]).role).toBe(role);
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(500);
    sockets[1].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0]).role).toBe(role);
    remote.dispose();
  });

  it.each(['kicked', 'roomFull', 'roomStarted', 'spectatorsFull', 'wrongShard', 'badNickname', 'badRequest', 'tooManyRequests'] as const)('terminates an initial %s rejection without reconnecting', async (code) => {
    vi.useFakeTimers();
    setConnectivity('online', 'AdaGuest');
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const onTerminated = vi.fn();
    const remote = session({ onTerminated });
    remote.join('ABCDEF', 'Ada', 'player');
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', code, message: 'Unavailable' }) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onTerminated).toHaveBeenCalledExactlyOnceWith('Unavailable', code);
    expect(remote.localPlayerId).toBeNull();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
  });

  it('freezes the account name and marker without changing the guest nickname or socket URL', async () => {
    vi.useFakeTimers();
    setConnectivity('online', 'Account');
    const identity = new AccountIdentity({ sessionId: 'frozen-session-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' }, getConnectivity());
    vi.spyOn(accountStore, 'getSnapshot').mockReturnValue({ status: 'signed-in', account: identity, error: null, tagChoice: null });
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const remote = session();
    remote.join('ABCDEF', 'Account');
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    expect(sockets[0].url).toBe('wss://example.test');
    const join = JSON.parse(sockets[0].send.mock.calls[0][0]);
    expect(join.accountSessionId).toBe(identity.sessionId);
    expect(join.nickname).toBe('AlexM');
    expect(getConnectivity().name).toBe('Account');
    expect(join).not.toHaveProperty('clientId');
    setConnectivity('online', 'ChangedTag');
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(500);
    sockets[1].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({
      accountSessionId: identity.sessionId, nickname: 'AlexM',
    });
    expect(getConnectivity().name).toBe('ChangedTag');
    identity.revoke();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets[1].close).toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
    remote.dispose();
  });

  it('does not open a pending account connection after logout', async () => {
    setConnectivity('online', 'Account');
    const identity = new AccountIdentity({ sessionId: 'frozen-session-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' }, getConnectivity());
    vi.spyOn(accountStore, 'getSnapshot').mockReturnValue({ status: 'signed-in', account: identity, error: null, tagChoice: null });
    let resolve!: (value: ReturnType<typeof endpoint>) => void;
    shardUrlFor.mockImplementation(() => new Promise(complete => { resolve = complete; }));
    const sockets = fakeSockets();
    const remote = session();
    remote.join('ABCDEF', 'Account');
    identity.revoke();
    resolve(endpoint('https://example.test'));
    await Promise.resolve();
    expect(sockets).toHaveLength(0);
  });

  it('keeps a guest membership guest-owned when an account signs in later', async () => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ playerId: 'frozen-guest' }) });
    setConnectivity('online', 'GuestOne');
    const snapshot = vi.spyOn(accountStore, 'getSnapshot').mockReturnValue({ status: 'guest', account: null, error: null, tagChoice: null });
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const remote = session();
    remote.join('ABCDEF', 'GuestOne');
    snapshot.mockReturnValue({ status: 'signed-in', account: new AccountIdentity({ sessionId: 'new-account-12345678', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' }, getConnectivity()), error: null, tagChoice: null });
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    const join = JSON.parse(sockets[0].send.mock.calls[0][0]);
    expect(join.clientId).toBe('frozen-guest');
    expect(join.nickname).toBe('GuestOne');
    expect(join).not.toHaveProperty('accountSessionId');
    remote.dispose();
  });

  it('does not retry an account rejection as a guest', async () => {
    vi.useFakeTimers();
    setConnectivity('online', 'Account');
    const identity = new AccountIdentity({ sessionId: 'frozen-session-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' }, getConnectivity());
    vi.spyOn(accountStore, 'getSnapshot').mockReturnValue({ status: 'signed-in', account: identity, error: null, tagChoice: null });
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const remote = session();
    remote.join('ABCDEF', 'Account');
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', code: 'authenticationRequired', message: 'Sign in again.' }) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].close).toHaveBeenCalled();
  });

  it('captures the saved rotation mode for retries and refreshes it only on a new join', async () => {
    vi.useFakeTimers();
    const sockets = fakeSockets();
    let rotationMode = 'stable';
    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify({ settingsVersion: 2, settings: { rotationMode }, playerId: 'test-private-id' }),
    });
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    setConnectivity('online', 'AdaGuest');
    const remote = session();
    remote.join('ABCDEF', 'Ada');
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[0].send.mock.calls[0][0])).toMatchObject({ rotationMode: 'stable' });
    rotationMode = 'srs';
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(500);
    await waitForSocket(sockets, 1);
    sockets[1].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ rotationMode: 'stable' });
    remote.join('UVWXYZ', 'Ada');
    await waitForSocket(sockets, 2);
    sockets[2].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[2].send.mock.calls[0][0])).toMatchObject({ rotationMode: 'srs' });
    remote.dispose();
  });

  it('stops sends, heartbeats, and reconnects on an open socket when Offline is selected', async () => {
    vi.useFakeTimers();
    const sockets = fakeSockets();
    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify({ playerId: 'test-private-id' }),
    });
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    setConnectivity('online', 'AdaGuest');
    const remote = session();
    remote.join('ABCDEF', 'Ada');
    await waitForSocket(sockets);
    sockets[0].dispatchEvent(new Event('open'));
    expect(sockets[0].send).toHaveBeenCalledTimes(1);
    setConnectivity('offline', 'AdaGuest');
    remote.sendInput(['hardDrop'], 'inactive-round');
    sockets[0].dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify({ type: 'ping', id: 1 }) }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    expect(sockets[0].send).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
  });
  it('never discovers a shard or opens a socket Offline', () => {
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    const remote = session();
    remote.join('ABCDEF', 'Ada');
    remote.sendInput(['hardDrop'], 'inactive-round');
    expect(shardUrlFor).not.toHaveBeenCalled();
    expect(socket).not.toHaveBeenCalled();
    remote.dispose();
  });

  it('cannot open a socket after a pending lookup is revoked', async () => {
    setConnectivity('online', 'AdaGuest');
    let finish: (value: ReturnType<typeof endpoint>) => void = () => {};
    shardUrlFor.mockReturnValue(
      new Promise<ReturnType<typeof endpoint>>((resolve) => {
        finish = resolve;
      }),
    );
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    const remote = session();
    remote.join('ABCDEF', 'Ada');
    setConnectivity('offline', 'AdaGuest');
    setConnectivity('online', 'AdaGuest');
    finish(endpoint('https://example.test'));
    await Promise.resolve();
    expect(socket).not.toHaveBeenCalled();
    remote.dispose();
  });

  it('replaces a pending room lookup instead of letting it open into the new membership', async () => {
    const sockets = fakeSockets();
    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify({ playerId: 'test-private-id' }),
    });
    setConnectivity('online', 'AdaGuest');
    let finishFirst: (value: ReturnType<typeof endpoint>) => void = () => {};
    shardUrlFor
      .mockReturnValueOnce(new Promise<ReturnType<typeof endpoint>>((resolve) => {
        finishFirst = resolve;
      }))
      .mockResolvedValueOnce(endpoint('https://second.example.test'));
    const remote = session();

    remote.join('ABCDEF', 'Ada');
    remote.join('UVWXYZ', 'Ada');
    await waitForSocket(sockets);
    expect(sockets).toHaveLength(1);
    sockets[0].dispatchEvent(new Event('open'));
    expect(sockets[0].send).toHaveBeenCalledWith(expect.stringContaining('"code":"UVWXYZ"'));

    finishFirst(endpoint('https://first.example.test'));
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    remote.dispose();
  });

  it('disposes an active room membership idempotently', async () => {
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    setConnectivity('online', 'AdaGuest');
    const onConnectionChange = vi.fn();
    const remote = session({ onConnectionChange });
    remote.join('ABCDEF', 'Ada');
    await waitForSocket(sockets);

    remote.dispose();
    remote.dispose();

    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    expect(onConnectionChange).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe('generated server message validation', () => {
  it('strips unknown room fields and silently ignores unknown message types', async () => {
    const onRoom = vi.fn();
    const onError = vi.fn();
    const onTerminated = vi.fn();
    const { remote, socket } = await openRemote({ onRoom, onError, onTerminated });
    sendData(socket, JSON.stringify({
      ...joinedMessage({ ...wireRoom(), futureRoomField: 'ignored' }), futureMessageField: true,
    }));
    expect(onRoom).toHaveBeenCalledOnce();
    expect(onRoom.mock.calls[0]![0]).not.toHaveProperty('futureRoomField');

    sendData(socket, JSON.stringify({ type: 'futureMessage', futureMessageField: true }));
    sendData(socket, JSON.stringify({ type: 42 }));
    expect(onError).not.toHaveBeenCalled();
    expect(onTerminated).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    remote.dispose();
  });

  it('degrades unknown game modes to the established room and match messages', async () => {
    const onError = vi.fn();
    const { remote, socket } = await openRemote({ onError });
    sendData(socket, JSON.stringify(joinedMessage()));
    onError.mockClear();

    sendData(socket, JSON.stringify({ type: 'room', room: { ...wireRoom(), gameMode: 'futureMode' } }));
    expect(onError).toHaveBeenLastCalledWith('The server sent an incompatible room. Refresh Neonfall to continue.');
    onError.mockClear();

    const config = soloMatchConfig({ gameMode: 'marathon', seed: 1 });
    sendData(socket, JSON.stringify({ type: 'started', config: { ...config, gameMode: 'futureMode' }, snapshotHz: 20 }));
    expect(onError).toHaveBeenCalledExactlyOnceWith('This match is not supported. Refresh Neonfall to continue.');
    remote.dispose();
  });

  it('terminates an invalid joined room and reports malformed JSON or snapshot shapes without throwing', async () => {
    const onError = vi.fn();
    const onTerminated = vi.fn();
    const first = await openRemote({ onError, onTerminated });
    sendData(first.socket, JSON.stringify(joinedMessage({ ...wireRoom(), gameMode: 'futureMode' })));
    expect(onTerminated).toHaveBeenCalledExactlyOnceWith('The server sent an incompatible room. Refresh Neonfall to continue.', undefined);
    first.remote.dispose();

    onError.mockClear();
    const second = await openRemote({ onError });
    expect(() => sendData(second.socket, '{')).not.toThrow();
    expect(() => sendData(second.socket, JSON.stringify({ type: 'snapshot', snapshot: null, events: [] }))).not.toThrow();
    expect(onError.mock.calls).toEqual([
      ['The server sent an invalid message.'],
      ['The server sent an invalid match snapshot.'],
    ]);
    second.remote.dispose();
  });
});

describe('updated room assignments', () => {
  it.each([
    { playerId: 's1', spectator: true, playerCount: 2 },
    { playerId: 'p3', spectator: false, playerCount: 3 },
  ])(
    'uses $playerId for room callbacks and match startup after a role change',
    async (assignment) => {
      const sockets = fakeSockets();
      vi.stubGlobal('localStorage', {
        getItem: () => JSON.stringify({ playerId: 'test-private-id' }),
      });
      shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
      setConnectivity('online', 'BobGuest');
      const observed: Array<{ playerId: string | null; spectator: boolean | undefined }> = [];
      const onStarted = vi.fn();
      const remote: RemoteSession = session({
        onRoom: (room) =>
          observed.push({
            playerId: remote.localPlayerId,
            spectator: room.players.find((player) => player.id === remote.localPlayerId)?.spectator,
          }),
        onStarted,
      });

      remote.join('ABCDEF', 'Bob');
      await waitForSocket(sockets);
      const socket = sockets[0];
      socket.dispatchEvent(new Event('open'));
      const receive = (message: ServerMessage) =>
        socket.dispatchEvent(new MessageEvent('message', { data: wireJson(message) }));
      const assign = (playerId: string, spectator: boolean) => {
        const room: RoomState = {
          code: 'ABCDEF',
          visibility: 'private',
          name: null,
          matchMode: 'versus',
          gameMode: 'marathon',
          extended: false,
          powers: false,
          started: false,
          phase: 'lobby',
          roundId: null,
          lobbyRevision: 0,
          maxPlayers: 4,
          maxSpectators: 5,
          players: [
            {
              id: 'p1',
              name: 'Alice',
              host: true,
              spectator: false,
              ready: false,
              connected: true,
              ping: null,
            },
            {
              id: playerId,
              name: 'Bob',
              host: false,
              spectator,
              ready: false,
              connected: true,
              ping: null,
            },
          ],
        };
        if (playerId !== 'p2') {
          room.players.push({
            id: 'p2',
            name: 'Cara',
            host: false,
            spectator: false,
            ready: false,
            connected: true,
            ping: null,
          });
        }
        receive({
          type: 'joined',
          protocolVersion: NETWORK_PROTOCOL_VERSION,
          serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
          minProtocolVersion: NETWORK_PROTOCOL_VERSION,
          playerId,
          resumeToken: 'test-resume-token',
          room,
        });
        return room;
      };
      assign('p2', false);
      const watching = assign('s1', true);
      const currentRoom = !assignment.spectator ? assign(assignment.playerId, false) : watching;
      expect(observed[0]).toEqual({ playerId: 'p2', spectator: false });
      expect(observed[1]).toEqual({ playerId: 's1', spectator: true });
      expect(observed.at(-1)).toEqual({
        playerId: assignment.playerId,
        spectator: assignment.spectator,
      });
      const config = versusMatchConfig({
        gameMode: 'marathon',
        seed: 0,
        playerCount: assignment.playerCount,
      });
      receive({
        type: 'room',
        room: {
          ...currentRoom,
          phase: 'playing',
          started: true,
          roundId: config.matchId,
          lobbyRevision: 1,
        },
      });
      receive({ type: 'started', config, snapshotHz: 20 });
      expect(onStarted).toHaveBeenCalledExactlyOnceWith(config, assignment.playerId, 20);
      remote.dispose();
    },
  );
});

describe('round-bound sessions and input producers', () => {
  async function connected(spectator = false, roomOverrides: Partial<RoomState> = {}) {
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    setConnectivity('online', 'AdaGuest');
    const handlers: RemoteSessionHandlers = {
      onRoom: vi.fn(),
      onStarted: vi.fn(),
      onSnapshot: vi.fn(),
      onEnded: vi.fn(),
      onError: vi.fn(),
      onConnectionChange: vi.fn(),
      onScoreStatus: vi.fn(),
      onTerminated: vi.fn(),
      onLobbyFeedback: vi.fn(),
    };
    const remote = new RemoteSession(handlers);
    remote.join('ABCDEF', 'Ada');
    const socket = await waitForSocket(sockets);
    socket.dispatchEvent(new Event('open'));
    const room: RoomState = {
      code: 'ABCDEF',
      visibility: 'private',
      name: null,
      matchMode: 'versus',
      gameMode: 'marathon',
      extended: false,
      powers: false,
      phase: 'lobby',
      roundId: null,
      lobbyRevision: 1,
      started: false,
      maxPlayers: 4,
      maxSpectators: 5,
      players: [
        {
          id: 'p1',
          name: 'Ada',
          connected: true,
          ready: false,
          host: true,
          spectator: false,
          ping: null,
        },
        {
          id: 'p2',
          name: 'Bob',
          connected: true,
          ready: false,
          host: false,
          spectator: false,
          ping: null,
        },
        ...(spectator
          ? [
              {
                id: 's1',
                name: 'Watcher',
                connected: true,
                ready: false,
                host: false,
                spectator: true,
                ping: null,
              },
            ]
          : []),
      ],
      ...roomOverrides,
    };
    const receive = (message: ServerMessage) =>
      socket.dispatchEvent(new MessageEvent('message', { data: wireJson(message) }));
    receive({
      type: 'joined',
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      playerId: spectator ? 's1' : 'p1',
      resumeToken: 'private-resume',
      room,
    });
    const config = (id: string) =>
      versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2, matchId: id });
    const start = (match: MatchConfig, revision: number) => {
      receive({
        type: 'room',
        room: {
          ...room,
          phase: 'playing',
          started: true,
          roundId: match.matchId,
          lobbyRevision: revision,
        },
      });
      receive({ type: 'started', config: match, snapshotHz: 20 });
    };
    const finish = (match: MatchConfig, revision: number) => {
      const snapshot = new Match(match).snapshot();
      snapshot.finished = true;
      snapshot.outcome.finished = true;
      receive({ type: 'snapshot', snapshot, events: [] });
      receive({ type: 'ended', matchId: match.matchId });
      receive({
        type: 'room',
        room: {
          ...room,
          phase: 'results',
          started: false,
          roundId: match.matchId,
          lobbyRevision: revision,
        },
      });
    };
    const feedback = () => vi.mocked(handlers.onLobbyFeedback!).mock.calls.at(-1)![0];
    return { remote, room, handlers, socket, sockets, receive, config, start, finish, feedback };
  }

  it('accepts an Architect joined reply under the current protocol', async () => {
    const current = await connected(false, { gameMode: 'architect', matchMode: 'solo' });
    try {
      expect(current.handlers.onError).not.toHaveBeenCalled();
      expect(current.handlers.onTerminated).not.toHaveBeenCalled();
      expect(current.handlers.onRoom).toHaveBeenCalledWith(current.room);
      expect(current.handlers.onConnectionChange).toHaveBeenCalledWith(true);
      expect(current.remote.localPlayerId).toBe('p1');
      expect(current.socket.close).not.toHaveBeenCalled();
    } finally {
      current.remote.dispose();
    }
  });

  it.each([
    ['legacy object', { 0: 0 }],
    ['legacy array', Array<number>(400).fill(0)],
    ['invalid alphabet', '!'.repeat(536)],
    ['short buffer', btoa('\0'.repeat(399))],
    ['long buffer', btoa('\0'.repeat(401))],
    ['noncanonical padding bits', `${'A'.repeat(533)}B==`],
  ])('rejects %s cells atomically and accepts the next valid snapshot', async (_label, cells) => {
    const current = await connected();
    const config = current.config('compact-cells');
    const match = new Match(config);
    try {
      current.start(config, 2);
      const first = match.advance().snapshot;
      current.receive({ type: 'snapshot', snapshot: first, events: [] });
      const onSnapshot = vi.mocked(current.handlers.onSnapshot);
      expect(onSnapshot).toHaveBeenCalledTimes(1);
      const retained = onSnapshot.mock.calls[0][0];
      expect(retained.boards.every((board) => board.cells instanceof Uint8Array)).toBe(true);
      expect(retained).toEqual(first);
      const invalid = match.advance().snapshot;
      sendData(current.socket, JSON.stringify({ type: 'snapshot', events: [], snapshot: {
        ...invalid, boards: invalid.boards.map((board, index) => ({
          ...board, cells: index === 1 ? cells : btoa(String.fromCharCode(...board.cells)),
        })),
      } }));
      expect(current.handlers.onError).toHaveBeenLastCalledWith('The server sent an invalid match snapshot.');
      expect(onSnapshot).toHaveBeenCalledTimes(1);
      expect(retained).toEqual(first);
      const next = match.advance().snapshot;
      current.receive({ type: 'snapshot', snapshot: next, events: [] });
      expect(onSnapshot).toHaveBeenCalledTimes(2);
      expect(onSnapshot).toHaveBeenLastCalledWith(next, []);
    } finally { current.remote.dispose(); }
  });

  it('rebuilds snapshots from deltas, waits for a full one after a mismatch and rejects invalid results', async () => {
    const current = await connected();
    const config = current.config('delta-stream');
    const match = new Match(config);
    const onSnapshot = vi.mocked(current.handlers.onSnapshot);
    const delta = (from: MatchSnapshot, to: MatchSnapshot): Extract<ServerMessage, { type: 'snapshotDelta' }> =>
      ({ type: 'snapshotDelta', delta: diffSnapshot(from, to)!, events: [] });
    try {
      current.start(config, 2);
      const [first, second, third, fourth, fifth, sixth] = Array.from({ length: 6 }, () => match.advance().snapshot);
      current.receive({ type: 'snapshot', snapshot: first!, events: [] });
      current.receive(delta(first!, second!));
      expect(onSnapshot).toHaveBeenCalledTimes(2);
      expect(onSnapshot).toHaveBeenLastCalledWith(second, []);
      current.receive(delta(third!, fourth!));
      expect(onSnapshot).toHaveBeenCalledTimes(2);
      expect(current.handlers.onError).not.toHaveBeenCalled();
      current.receive({ type: 'snapshot', snapshot: fourth!, events: [] });
      current.receive(delta(fourth!, fifth!));
      expect(onSnapshot).toHaveBeenCalledTimes(4);
      expect(onSnapshot).toHaveBeenLastCalledWith(fifth, []);
      for (const change of [{ s: { cells: null } }, { x: ['cells'] }, { s: { dimensions: { width: 1, height: 1 } } }]) {
        const broken = delta(fifth!, sixth!);
        broken.delta.b = { 0: change };
        current.receive(broken);
      }
      expect(onSnapshot).toHaveBeenCalledTimes(4);
      const invalid = delta(fifth!, sixth!);
      invalid.delta.b = { 0: { s: { status: 'exploded' } } };
      current.receive(invalid);
      expect(current.handlers.onError).toHaveBeenLastCalledWith('The server sent an invalid match snapshot.');
      expect(onSnapshot).toHaveBeenCalledTimes(4);
    } finally { current.remote.dispose(); }
  });

  it('keeps a finished round\'s received frames for replay, plays and seeks them, and drops them for the next round', async () => {
    const current = await connected();
    const config = current.config('recorded-round');
    const match = new Match(config);
    const delta = (from: MatchSnapshot, to: MatchSnapshot): Extract<ServerMessage, { type: 'snapshotDelta' }> =>
      ({ type: 'snapshotDelta', delta: diffSnapshot(from, to)!, events: [] });
    try {
      current.start(config, 2);
      const snapshots: MatchSnapshot[] = [];
      let previous: MatchSnapshot | null = null;
      for (let tick = 1; tick <= 120; tick++) {
        match.enqueue('p1', tick % 20 === 0 ? ['hardDrop'] : []);
        const next = match.advance().snapshot;
        if (tick % 3 !== 0) continue;
        current.receive(previous && snapshots.length % 20 !== 0 ? delta(previous, next) : { type: 'snapshot', snapshot: next, events: [] });
        snapshots.push(next);
        previous = next;
      }
      expect(current.remote.roundRecording(config.matchId)).toBeNull();
      const terminal = { ...previous!, tick: previous!.tick + 3, finished: true, outcome: { ...previous!.outcome, finished: true } };
      current.receive({ type: 'snapshot', snapshot: terminal, events: [] });
      current.receive({ type: 'ended', matchId: config.matchId });
      current.receive({ type: 'snapshot', snapshot: terminal, events: [] });
      const recording = current.remote.roundRecording(config.matchId);
      if (!recording || recording === 'limit') throw new Error('No recording');
      expect(recording.frames).toHaveLength(snapshots.length + 1);
      expect(recording.frames.filter((frame) => frame.full)).toHaveLength(3);
      expect(recording.totalTicks).toBe(terminal.tick);
      expect(current.remote.roundRecording(config.matchId)).toBe(recording);

      let pump: (() => void) | null = null;
      const clock = {
        get running() { return pump !== null; },
        start(next: () => void) { pump = next; },
        stop() { pump = null; },
      };
      const shown: MatchSnapshot[] = [];
      const seeked: MatchSnapshot[] = [];
      const playback = new RecordingPlaybackSource(recording, {
        onSnapshot: (snapshot) => shown.push(snapshot),
        onReplaySeeked: (snapshot) => seeked.push(snapshot),
      }, 20, clock);
      playback.startReplay({ version: 1, config, frames: [], totalTicks: recording.totalTicks }, 2);
      await Promise.resolve();
      expect(shown).toEqual([snapshots[0]]);
      playback.resume();
      while (clock.running) (pump as unknown as () => void)();
      expect(shown.at(-1)).toEqual(terminal);
      expect(shown.length).toBeGreaterThan(snapshots.length / 2);
      for (const target of [snapshots[25]!.tick, snapshots[25]!.tick + 1, 0, snapshots[39]!.tick]) {
        playback.seekReplay(target);
        expect(seeked.at(-1)).toEqual(snapshots.findLast((snapshot) => snapshot.tick <= Math.max(target, snapshots[0]!.tick)));
      }
      playback.dispose();

      // At 0.25x a 3-tick frame gap takes twelve 60Hz steps.
      const slow: MatchSnapshot[] = [];
      const slowPlayback = new RecordingPlaybackSource(recording, { onSnapshot: (snapshot) => slow.push(snapshot) }, 20, clock);
      slowPlayback.startReplay({ version: 1, config, frames: [], totalTicks: recording.totalTicks }, 0.25);
      await Promise.resolve();
      slowPlayback.resume();
      for (let step = 0; step < 11; step++) (pump as unknown as () => void)();
      expect(slow).toEqual([snapshots[0]]);
      (pump as unknown as () => void)();
      expect(slow.at(-1)).toEqual(snapshots[1]);
      slowPlayback.dispose();

      const later = current.config('later-round');
      current.start(later, 3);
      expect(current.remote.roundRecording(config.matchId)).toBeNull();
    } finally { current.remote.dispose(); }
  });

  it('accepts Architect room settings, authoritative starts and snapshots', async () => {
    const current = await connected();
    try {
      vi.mocked(current.handlers.onRoom).mockClear();
      current.socket.send.mockClear();
      const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
      current.remote.configure({ matchMode: 'solo', gameMode: 'architect', extended: false, powers: false });
      current.receive({ type: 'room', room: { ...current.room, gameMode: 'architect', matchMode: 'solo', lobbyRevision: 2 } });
      current.receive({ type: 'room', room: { ...current.room, gameMode: 'architect', matchMode: 'solo',
        phase: 'playing', started: true, roundId: config.matchId, lobbyRevision: 3 } });
      current.receive({ type: 'started', config, snapshotHz: 20 });
      const snapshot = new Match(config).snapshot();
      current.receive({ type: 'snapshot', snapshot, events: [] });
      expect(current.handlers.onRoom).toHaveBeenCalled();
      expect(current.handlers.onStarted).toHaveBeenCalledWith(config, 'p1', 20);
      expect(current.handlers.onSnapshot).toHaveBeenCalledWith(expect.objectContaining({
        matchId: config.matchId, gameMode: 'architect', tick: snapshot.tick,
        boards: [expect.objectContaining({ boardId: snapshot.boards[0].boardId, architect: snapshot.boards[0].architect })],
      }), []);
      expect(current.handlers.onError).not.toHaveBeenCalled();
      expect(current.socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
        type: 'configure', settings: { matchMode: 'solo', gameMode: 'architect', extended: false, powers: false }, lobbyRevision: 1,
      }));
    } finally {
      current.remote.dispose();
    }
  });

  it.each(['solo', 'coopStandard', 'coopWide', 'versus', 'war', 'powers', 'teamWar'] as const)('retains authoritative %s eligibility when started arrives before or after room', async (scope) => {
    for (const startedFirst of [false, true]) {
    const current = await connected();
    const match = soloMatchConfig({ gameMode: 'marathon', seed: 0, matchId: 'eligible-round' });
    const leaderboardEligibility: RoomLeaderboardEligibility = { state: 'eligible', scope, recipientId: 'p1' };
    const started: ServerMessage = { type: 'started', config: match, snapshotHz: 20, leaderboardEligibility };
    const room: RoomState = { ...current.room, phase: 'playing', started: true, roundId: match.matchId, lobbyRevision: 2, leaderboardEligibility };
    if (startedFirst) current.receive(started);
    current.receive({ type: 'room', room });
    if (!startedFirst) current.receive(started);
    expect(current.handlers.onStarted).toHaveBeenCalledExactlyOnceWith(match, 'p1', 20, leaderboardEligibility);
    expect(current.handlers.onRoom).toHaveBeenLastCalledWith(room);
    current.receive({ type: 'room', room: { ...room, lobbyRevision: 3, leaderboardEligibility: { state: 'unranked', reason: 'substitute' } } });
    current.receive({ type: 'room', room });
    expect(current.handlers.onRoom).toHaveBeenLastCalledWith(expect.objectContaining({ leaderboardEligibility: { state: 'unranked', reason: 'substitute' } }));
    current.remote.dispose();
    }
  });

  it.each([undefined, null, {}, { state: 'eligible', scope: 'onlineVersus', recipientId: 'p1' },
    { state: 'eligible', scope: 'coop', recipientId: 'p1' }, { state: 'eligible', scope: 'coopWide', recipientId: 'acct:private' },
    { state: 'unranked', reason: 'invented' }])(
    'tolerates missing or invalid optional eligibility without guessing: %j', async (value) => {
      const current = await connected();
      const match = current.config('legacy-round');
      const metadata = value === undefined ? {} : { leaderboardEligibility: value as RoomLeaderboardEligibility };
      current.receive({ type: 'room', room: { ...current.room, phase: 'playing', started: true, roundId: match.matchId, lobbyRevision: 2, ...metadata } });
      current.receive({ type: 'started', config: match, snapshotHz: 20, ...metadata });
      expect(current.handlers.onStarted).toHaveBeenCalledExactlyOnceWith(match, 'p1', 20);
      expect(vi.mocked(current.handlers.onRoom).mock.calls.at(-1)![0]).not.toHaveProperty('leaderboardEligibility');
      expect(current.handlers.onError).not.toHaveBeenCalled();
      current.remote.dispose();
    },
  );

  it('recovers the same round explicitly after Leave with the persisted credential', async () => {
    const h = await connected();
    const match = h.config('saved-round');
    h.start(match, 2);
    const saved = getRoomResume().ticket!;
    expect(saved).toMatchObject({ code: h.room.code, matchId: match.matchId, resumeToken: 'private-resume', generation: 0 });
    h.remote.leave();
    const ticket = getRoomResume().ticket!;
    expect(ticket).toEqual({ ...saved, seenAt: ticket.seenAt });
    const recovered = session();
    expect(h.sockets).toHaveLength(1);
    recovered.rejoin(ticket);
    const socket = await waitForSocket(h.sockets, 1);
    socket.dispatchEvent(new Event('open'));
    expect(JSON.parse(socket.send.mock.calls[0]![0])).toMatchObject({
      type: 'join', resumeToken: ticket.resumeToken, resumeMatchId: match.matchId, resumeGeneration: 0, rejoin: true,
    });
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: ticket.resumeToken,
      resumeGeneration: 1, room: { ...h.room, phase: 'playing', started: true, roundId: match.matchId, lobbyRevision: 3 },
    }) }));
    expect(recovered.localPlayerId).toBe('p1');
    expect(getRoomResume().ticket?.generation).toBe(0);
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'started', config: match, snapshotHz: 20 }) }));
    expect(getRoomResume().ticket?.generation).toBe(1);
    recovered.dispose();
  });

  it('refreshes the saved round while connected so Rejoin expires five minutes after last contact', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const h = await connected();
    h.start(h.config('fresh-round'), 2);
    expect(getRoomResume().ticket?.seenAt).toBe(1_000_000);
    vi.setSystemTime(1_029_999);
    h.receive({ type: 'ping', id: 1 });
    expect(getRoomResume().ticket?.seenAt).toBe(1_000_000);
    vi.setSystemTime(1_030_000);
    h.receive({ type: 'ping', id: 2 });
    expect(getRoomResume().ticket?.seenAt).toBe(1_030_000);
    vi.setSystemTime(1_100_000);
    h.remote.leave();
    expect(getRoomResume().ticket?.seenAt).toBe(1_100_000);
    expect(getRoomResume(1_100_000 + ROOM_RESUME_MAX_AGE_MS - 1).ticket).not.toBeNull();
    expect(getRoomResume(1_100_000 + ROOM_RESUME_MAX_AGE_MS).ticket).toBeNull();
  });

  it('does not offer durable recovery for a one-player round in a multiplayer lobby', async () => {
    const h = await connected();
    const match = soloMatchConfig({ gameMode: 'marathon', seed: 7, matchId: 'solo-round' });
    h.receive({ type: 'room', room: { ...h.room, phase: 'playing', started: true,
      roundId: match.matchId, lobbyRevision: 2, players: [h.room.players[0]] } });
    expect(getRoomResume().ticket).toBeNull();
    h.receive({ type: 'started', config: match, snapshotHz: 20 });
    expect(getRoomResume().ticket).toBeNull();
    h.remote.leave();
    expect(getRoomResume().ticket).toBeNull();
  });

  it('leaves tournament seats to the tournament lobby instead of saving an Online Play Rejoin', async () => {
    const h = await connected(false, { tournament: {
      tournamentId: 'tournament:2026-09-28:jst', matchId: 'r1m0', round: 1, rounds: 1, bestOf: 3,
      wins: [0, 0], games: 0, watchable: true, finished: false,
    } });
    h.start(h.config('tournament-game'), 2);
    expect(getRoomResume().ticket).toBeNull();
    h.remote.leave();
    expect(getRoomResume().ticket).toBeNull();
  });

  it('freezes input during maintenance and accepts the restored same-round frame without replaying events', async () => {
    vi.useFakeTimers();
    const current = await connected();
    const match = current.config('handoff-round');
    current.start(match, 2);
    const opened = current.socket;
    const snapshot = new Match(match).snapshot();
    const originalEvents = [{ boardId: snapshot.boards[0]!.boardId, events: [{ kind: 'move', playerId: 'p1' }] }];
    current.receive({ type: 'snapshot', snapshot, events: originalEvents as never });

    current.socket.dispatchEvent(new Event('close'));
    await vi.advanceTimersByTimeAsync(500);
    const replacement = current.sockets[1]!;
    replacement.dispatchEvent(new Event('open'));
    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: 'private-resume',
      resumeGeneration: 1, room: { ...current.room, phase: 'playing', started: true,
        roundId: match.matchId, lobbyRevision: 3, maintenance: false },
    }) }));
    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'started', config: match, snapshotHz: 20 }) }));
    replacement.dispatchEvent(new MessageEvent('message', { data: wireJson({ type: 'snapshot', snapshot, events: originalEvents }) }));
    expect(current.handlers.onSnapshot).toHaveBeenLastCalledWith(snapshot, []);
    expect(JSON.parse(replacement.send.mock.calls[0]![0])).toMatchObject({
      resumeToken: 'private-resume', resumeMatchId: match.matchId, resumeGeneration: 0,
    });

    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'room', room: {
      ...current.room, phase: 'playing', started: true, roundId: match.matchId, lobbyRevision: 4, maintenance: true,
    } }) }));
    const sends = replacement.send.mock.calls.length;
    current.remote.sendInput(['hardDrop'], match.matchId);
    expect(replacement.send).toHaveBeenCalledTimes(sends);
    expect(vi.mocked(current.handlers.onRoom).mock.calls.at(-1)?.[0]).toMatchObject({ maintenance: true });

    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'room', room: {
      ...current.room, phase: 'playing', started: true, roundId: match.matchId, lobbyRevision: 5, maintenance: false,
    } }) }));
    current.remote.sendInput(['hardDrop'], match.matchId);
    expect(JSON.parse(replacement.send.mock.calls.at(-1)![0])).toMatchObject({ type: 'input', matchId: match.matchId });
    const roomCalls = vi.mocked(current.handlers.onRoom).mock.calls.length;
    sendData(opened, JSON.stringify({ type: 'room', room: {
      ...current.room, phase: 'lobby', roundId: null, lobbyRevision: 99,
    } }));
    expect(vi.mocked(current.handlers.onRoom).mock.calls).toHaveLength(roomCalls);
    current.remote.dispose();
  });

  it.each(['', '   '])('retains guest recovery while a blank name revokes Online permission (%j)', async (name) => {
    const h = await connected();
    const match = h.config('permission-round');
    h.start(match, 2);
    h.remote.leave();
    const ticket = getRoomResume().ticket!;
    const onError = vi.fn();
    const recovered = session({ onError });
    try {
      setConnectivity('online', name);
      expect(getConnectivity().mode).toBe('offline');
      recovered.rejoin(ticket);
      await Promise.resolve();
      expect(onError).toHaveBeenCalledWith('Online mode and a gamer tag are required.');
      expect(h.sockets).toHaveLength(1);
      expect(getRoomResume().ticket).toEqual(ticket);
      setConnectivity('online', 'UpdatedTag');
      expect(h.sockets).toHaveLength(1);
      recovered.rejoin(ticket);
      const socket = await waitForSocket(h.sockets, 1);
      socket.dispatchEvent(new Event('open'));
      expect(JSON.parse(socket.send.mock.calls[0]![0])).toMatchObject({
        type: 'join', resumeToken: ticket.resumeToken, resumeMatchId: match.matchId, rejoin: true,
      });
    } finally { recovered.dispose(); }
  });

  it('never stores a spectator membership as a recoverable playing seat', async () => {
    const h = await connected(true);
    h.start(h.config('watched-round'), 2);
    expect(getRoomResume().ticket).toBeNull();
    h.remote.leave();
    expect(getRoomResume().ticket).toBeNull();
  });

  it.each(['resumeUnavailable', 'roomNotFound'] as const)('clears a %s saved round without retrying as a new player or spectator', async (code) => {
    vi.useFakeTimers();
    const h = await connected();
    h.start(h.config('expired-round'), 2);
    const ticket = getRoomResume().ticket!;
    h.remote.leave();
    const recovered = session();
    recovered.rejoin(ticket);
    const socket = await waitForSocket(h.sockets, 1);
    socket.dispatchEvent(new Event('open'));
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'error', code, message: 'That round is gone.',
    }) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getRoomResume().ticket).toBeNull();
    expect(recovered.localPlayerId).toBeNull();
    expect(h.sockets).toHaveLength(2);
    expect(socket.send).toHaveBeenCalledOnce();
  });

  it('terminates a superseded tab without erasing the replacement ticket', async () => {
    vi.useFakeTimers();
    const h = await connected();
    h.start(h.config('shared-round'), 2);
    const previous = getRoomResume().ticket!;
    await saveRoomResume({ ...previous, generation: 1 }, previous);
    h.receive({ type: 'error', code: 'membershipReplaced', message: 'Rejoined elsewhere.' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.remote.localPlayerId).toBeNull();
    expect(getRoomResume().ticket?.generation).toBe(1);
    expect(h.sockets).toHaveLength(1);
  });

  it('does not erase a newer recovery ticket when the old room closes', async () => {
    const h = await connected();
    h.start(h.config('old-round'), 2);
    const previous = getRoomResume().ticket!;
    const next = { ...previous, code: 'BCDEFG', matchId: 'new-round', resumeToken: 'new-membership' };
    await saveRoomResume(next, previous);
    h.receive({ type: 'error', code: 'roomNotFound', message: 'The host left the lobby. This room is closed.' });
    expect(getRoomResume().ticket).toEqual(next);
    expect(h.remote.localPlayerId).toBeNull();
  });

  it('does not send gameplay before a replacement connection is admitted', async () => {
    vi.useFakeTimers();
    const h = await connected();
    const match = h.config('reconnecting-round');
    h.start(match, 2);
    h.socket.close();
    await vi.advanceTimersByTimeAsync(500);
    const socket = h.sockets[1]!;
    socket.dispatchEvent(new Event('open'));
    h.remote.sendInput(['hardDrop'], match.matchId);
    expect(socket.send).toHaveBeenCalledOnce();
    expect(JSON.parse(socket.send.mock.calls[0]![0])).toMatchObject({ resumeMatchId: match.matchId, resumeGeneration: 0 });
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: 'private-resume',
      room: { ...h.room, phase: 'playing', started: true, roundId: match.matchId, lobbyRevision: 3 },
    }) }));
    h.remote.sendInput(['hardDrop'], match.matchId);
    expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({ type: 'input', matchId: match.matchId });
    h.remote.dispose();
  });

  it('warns once when durable recovery cannot be saved without stopping gameplay', async () => {
    const h = await connected();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage blocked'); });
    const match = h.config('unsaved-round');
    h.start(match, 2);
    await vi.waitFor(() => expect(h.handlers.onError).toHaveBeenCalledWith(expect.stringContaining('Browser recovery could not be saved')));
    expect(h.remote.localPlayerId).toBe('p1');
    h.remote.sendInput(['hardDrop'], match.matchId);
    expect(JSON.parse(h.socket.send.mock.calls.at(-1)![0])).toMatchObject({ type: 'input' });
    h.remote.dispose();
  });

  it('keeps input and Leave available while an admitted credential waits for its storage lock', async () => {
    const h = await connected();
    let release: () => void = () => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('navigator', { locks: {
      request: async (_name: string, _options: LockOptions, callback: () => unknown) => {
        await waiting;
        return callback();
      },
    } });
    const match = h.config('waiting-for-storage');
    h.start(match, 2);
    expect(getRoomResume().ticket).toBeNull();
    h.remote.sendInput(['hardDrop'], match.matchId);
    expect(JSON.parse(h.socket.send.mock.calls.at(-1)![0])).toMatchObject({ type: 'input', matchId: match.matchId });
    h.remote.leave();
    release();
    await vi.waitFor(() => expect(getRoomResume().ticket).toMatchObject({ matchId: match.matchId, resumeToken: 'private-resume' }));
    expect(h.handlers.onError).not.toHaveBeenCalled();
  });

  it('keeps lobby feedback per sender and expires it without roster refreshes extending its lifetime', async () => {
    vi.useFakeTimers();
    const harness = await connected(true);
    const message = { type: 'lobbyFeedback' as const, playerId: 'p2', preset: 'hi' as const, lobbyRevision: 1 };
    harness.receive(message);
    const first = harness.feedback().messages[0];
    await vi.advanceTimersByTimeAsync(3000);
    harness.receive({ ...message, playerId: 's1', preset: 'thanks' });
    harness.receive({ type: 'room', room: { ...harness.room, players: harness.room.players.map((player) => ({ ...player, ping: 30, ready: true })) } });
    expect(harness.feedback().messages[0]).toEqual(first);
    expect(harness.feedback().messages).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(6999);
    expect(harness.feedback().messages).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.feedback().messages.map((entry) => entry.playerId)).toEqual(['s1']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(harness.feedback()).toEqual({ messages: [], canSend: true });
    expect(vi.getTimerCount()).toBe(0);
    harness.remote.dispose();
  });

  it('replaces lobby feedback, including repeated phrases, without stale expiry removing the replacement', async () => {
    vi.useFakeTimers();
    const harness = await connected();
    const message = { type: 'lobbyFeedback' as const, playerId: 'p2', preset: 'hi' as const, lobbyRevision: 1 };
    harness.receive(message);
    const first = harness.feedback().messages[0];
    await vi.advanceTimersByTimeAsync(3000);
    harness.receive(message);
    const repeated = harness.feedback().messages[0];
    expect(repeated.sequence).toBeGreaterThan(first.sequence);
    expect(repeated.expiresAt - first.expiresAt).toBe(3000);
    await vi.advanceTimersByTimeAsync(7000);
    expect(harness.feedback().messages).toEqual([repeated]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(harness.feedback().messages).toEqual([]);
    harness.remote.dispose();
  });

  it('lets spectators send lobby feedback once per cooldown and displays only the server echo', async () => {
    vi.useFakeTimers();
    const harness = await connected(true);
    harness.socket.send.mockClear();
    expect(harness.feedback().canSend).toBe(true);
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(true);
    expect(harness.socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'lobbyFeedback', preset: 'thanks', lobbyRevision: 1 }));
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    expect(harness.remote.sendLobbyFeedback('hi')).toBe(false);
    harness.receive({ type: 'lobbyFeedback', playerId: 's1', preset: 'thanks', lobbyRevision: 1 });
    expect(harness.feedback().messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2999);
    expect(harness.remote.sendLobbyFeedback('hi')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.feedback().canSend).toBe(true);
    expect(harness.remote.sendLobbyFeedback('hi')).toBe(true);
    expect(harness.socket.send).toHaveBeenCalledTimes(2);
    harness.remote.dispose();
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { preset: 'custom text' }, { preset: null }, { preset: {} }, { preset: 1 },
    { playerId: 'missing' }, { playerId: null }, { lobbyRevision: 0 }, { lobbyRevision: 2 },
    { lobbyRevision: '1' }, { lobbyRevision: null },
  ])('ignores invalid or stale lobby feedback %j', async (fields) => {
    vi.useFakeTimers();
    const harness = await connected();
    harness.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'lobbyFeedback', playerId: 'p2', preset: 'hi', lobbyRevision: 1, ...fields,
    }) }));
    expect(harness.feedback()).toEqual({ messages: [], canSend: true });
    expect(vi.getTimerCount()).toBe(0);
    harness.remote.dispose();
  });

  it('bounds lobby feedback to eleven connected humans and rejects bots or absent senders', async () => {
    vi.useFakeTimers();
    const harness = await connected();
    const players = Array.from({ length: 12 }, (_value, index) => ({
      ...harness.room.players[0], id: index < 6 ? `p${index + 1}` : `s${index - 5}`,
      spectator: index >= 6, host: index === 0,
    }));
    harness.receive({ type: 'room', room: { ...harness.room, players } });
    for (const player of players) harness.receive({ type: 'lobbyFeedback', playerId: player.id, preset: 'hi', lobbyRevision: 1 });
    expect(harness.feedback().messages).toHaveLength(11);
    harness.receive({ type: 'room', room: { ...harness.room, players: players.map((player, index) => ({
      ...player, ...(index === 1 ? { bot: { difficulty: 'easy' as const } } : {}), connected: index !== 2,
    })) } });
    for (const playerId of ['p2', 'p3', 'unknown']) harness.receive({ type: 'lobbyFeedback', playerId, preset: 'thanks', lobbyRevision: 1 });
    expect(harness.feedback().messages.map((entry) => entry.playerId)).not.toContain('p2');
    expect(harness.feedback().messages.map((entry) => entry.playerId)).not.toContain('p3');
    expect(harness.feedback().messages.map((entry) => entry.playerId)).not.toContain('unknown');
    harness.remote.dispose();
  });

  it('retains a delayed accepted echo cooldown when the next ordered message changes the lobby revision', async () => {
    vi.useFakeTimers();
    const harness = await connected();
    expect(harness.remote.sendLobbyFeedback('hi')).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    harness.receive({ type: 'lobbyFeedback', playerId: 'p1', preset: 'hi', lobbyRevision: 1 });
    harness.receive({ type: 'room', room: { ...harness.room, lobbyRevision: 2 } });
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    await vi.advanceTimersByTimeAsync(2500);
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(false);
    await vi.advanceTimersByTimeAsync(499);
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(true);
    expect(harness.socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'lobbyFeedback', preset: 'thanks', lobbyRevision: 2 }));
    expect(harness.handlers.onError).not.toHaveBeenCalled();
    harness.remote.dispose();
  });

  it('clears lobby feedback on new revisions and seat assignments without resetting the send cooldown', async () => {
    vi.useFakeTimers();
    const harness = await connected();
    expect(harness.remote.sendLobbyFeedback('hi')).toBe(true);
    harness.receive({ type: 'lobbyFeedback', playerId: 'p1', preset: 'hi', lobbyRevision: 1 });
    const room = { ...harness.room, lobbyRevision: 2, players: harness.room.players.map((player) => player.id === 'p1'
      ? { ...player, id: 's1', spectator: true } : player) };
    harness.receive({ type: 'joined', room, playerId: 's1', resumeToken: 'private-resume',
      protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION });
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(false);
    harness.receive({ type: 'lobbyFeedback', playerId: 'p1', preset: 'hi', lobbyRevision: 1 });
    expect(harness.feedback().messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(true);
    expect(harness.socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'lobbyFeedback', preset: 'thanks', lobbyRevision: 2 }));
    harness.remote.dispose();
  });

  it('does not send or replay lobby feedback during reconnect or before the replacement socket is admitted', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const harness = await connected();
    harness.remote.sendLobbyFeedback('hi');
    harness.receive({ type: 'lobbyFeedback', playerId: 'p1', preset: 'hi', lobbyRevision: 1 });
    harness.socket.close();
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    const replacement = harness.sockets[1];
    replacement.dispatchEvent(new Event('open'));
    const receive = (message: ServerMessage) => replacement.dispatchEvent(new MessageEvent('message', { data: wireJson(message) }));
    receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'hi', lobbyRevision: 1 });
    expect(harness.feedback().messages).toEqual([]);
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(false);
    receive({ type: 'joined', room: harness.room, playerId: 'p1', resumeToken: 'private-resume',
      protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION });
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'hi', lobbyRevision: 1 });
    expect(harness.feedback().messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(2750);
    expect(harness.feedback().canSend).toBe(true);
    // Only the join and the bot-runner offer that follows admission; no feedback was replayed.
    expect(replacement.send.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])).type)).toEqual(['join', 'botRunner']);
    harness.remote.dispose();
  });

  it('discards lobby feedback through playing, results and rematch transitions', async () => {
    vi.useFakeTimers();
    const harness = await connected();
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'hi', lobbyRevision: 1 });
    const match = harness.config('round-feedback');
    harness.start(match, 2);
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'hi', lobbyRevision: 2 });
    expect(harness.remote.sendLobbyFeedback('hi')).toBe(false);
    harness.finish(match, 3);
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'goodGame', lobbyRevision: 3 });
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    harness.receive({ type: 'room', room: { ...harness.room, lobbyRevision: 4 } });
    expect(harness.feedback()).toEqual({ messages: [], canSend: true });
    expect(vi.getTimerCount()).toBe(0);
    harness.remote.dispose();
  });

  it('keeps presets available through an online Tactics round and clears them on each revision', async () => {
    vi.useFakeTimers();
    const harness = await connected(false, { tactics: { length: 'quick' } });
    harness.receive({ type: 'room', room: { ...harness.room, phase: 'playing', started: true, roundId: 'tactics-round', lobbyRevision: 2 } });
    expect(harness.feedback()).toEqual({ messages: [], canSend: true });
    expect(harness.remote.sendLobbyFeedback('goodLuck')).toBe(true);
    expect(harness.socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'lobbyFeedback', preset: 'goodLuck', lobbyRevision: 2 }));
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'niceOne', lobbyRevision: 2 });
    expect(harness.feedback().messages.map((entry) => [entry.playerId, entry.preset])).toEqual([['p2', 'niceOne']]);
    harness.receive({ type: 'room', room: { ...harness.room, phase: 'results', started: true, roundId: 'tactics-round', lobbyRevision: 3 } });
    expect(harness.feedback().messages).toEqual([]);
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'goodGame', lobbyRevision: 3 });
    expect(harness.feedback().messages.map((entry) => entry.preset)).toEqual(['goodGame']);
    harness.remote.dispose();
  });

  it.each(['leave', 'dispose', 'offline', 'kick', 'replace'] as const)('clears lobby feedback and cancels old timers on %s', async (action) => {
    vi.useFakeTimers();
    const harness = await connected();
    harness.remote.sendLobbyFeedback('hi');
    harness.receive({ type: 'lobbyFeedback', playerId: 'p1', preset: 'hi', lobbyRevision: 1 });
    if (action === 'leave') harness.remote.leave();
    else if (action === 'dispose') harness.remote.dispose();
    else if (action === 'offline') setConnectivity('offline', 'AdaGuest');
    else if (action === 'kick') harness.receive({ type: 'error', code: 'kicked', message: 'Removed' });
    else {
      // The replacement's own lookup stays pending, so only the old membership's timers are in play.
      shardUrlFor.mockReturnValue(new Promise(() => {}));
      harness.remote.join('BCDEFG', 'Ada');
    }
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'thanks', lobbyRevision: 1 });
    expect(harness.remote.sendLobbyFeedback('thanks')).toBe(false);
    const calls = vi.mocked(harness.handlers.onLobbyFeedback!).mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(harness.handlers.onLobbyFeedback).toHaveBeenCalledTimes(calls);
    expect(vi.getTimerCount()).toBe(0);
    harness.remote.dispose();
  });

  it('refreshes expired lobby feedback after a late timer or hidden-tab return', async () => {
    vi.useFakeTimers();
    const harness = await connected();
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'hi', lobbyRevision: 1 });
    vi.spyOn(performance, 'now').mockReturnValue(harness.feedback().messages[0].expiresAt + 1);
    harness.remote.refreshLobbyFeedback();
    expect(harness.feedback()).toEqual({ messages: [], canSend: true });
    expect(vi.getTimerCount()).toBe(0);
    harness.remote.dispose();
  });

  it.each(['kicked', 'roomNotFound'] as const)('terminates a %s membership and ignores stale frames and reconnect callbacks', async (code) => {
    vi.useFakeTimers();
    const harness = await connected();
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'hi', lobbyRevision: 1 });
    harness.receive({ type: 'error', code, message: 'Removed from this room.' });
    expect(harness.handlers.onTerminated).toHaveBeenCalledExactlyOnceWith('Removed from this room.', code);
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    const roomCalls = vi.mocked(harness.handlers.onRoom).mock.calls.length;
    harness.receive({ type: 'room', room: harness.room });
    harness.receive({ type: 'started', config: harness.config('late-round'), snapshotHz: 20 });
    harness.receive({ type: 'lobbyFeedback', playerId: 'p2', preset: 'thanks', lobbyRevision: 1 });
    harness.socket.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.remote.localPlayerId).toBeNull();
    expect(harness.sockets).toHaveLength(1);
    expect(harness.handlers.onRoom).toHaveBeenCalledTimes(roomCalls);
    expect(harness.handlers.onStarted).not.toHaveBeenCalled();
    expect(harness.feedback()).toEqual({ messages: [], canSend: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['marathon', 'architect'] as const)('stops automatic %s lobby reconnects when the departed host receives roomNotFound', async (gameMode) => {
    vi.useFakeTimers();
    const h = await connected(false, { gameMode });
    h.socket.close();
    await vi.advanceTimersByTimeAsync(500);
    const socket = h.sockets[1]!;
    socket.dispatchEvent(new Event('open'));
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'error', code: 'roomNotFound', message: 'No room with that code.',
    }) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.handlers.onTerminated).toHaveBeenCalledExactlyOnceWith('No room with that code.', 'roomNotFound');
    expect(h.sockets).toHaveLength(2);
    expect(socket.send).toHaveBeenCalledOnce();
    expect(h.remote.localPlayerId).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the confirmation revision on a kick even after the roster changes', async () => {
    const harness = await connected();
    const revision = harness.room.lobbyRevision;
    harness.receive({ type: 'room', room: { ...harness.room, lobbyRevision: revision + 1 } });
    harness.remote.kick('p2', revision);
    expect(harness.socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'kick', playerId: 'p2', lobbyRevision: revision }));
    harness.remote.dispose();
  });

  it('sends protocol identity and the latest lobby revision', async () => {
    const h = await connected();
    expect(h.socket.send).toHaveBeenCalledWith(
      expect.stringContaining(`"protocolVersion":${NETWORK_PROTOCOL_VERSION}`),
    );
    h.remote.setReady(true);
    expect(h.socket.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: 'ready', ready: true, lobbyRevision: 1 }),
    );
    h.receive({ type: 'room', room: { ...h.room, lobbyRevision: 4 } });
    h.remote.startMatch();
    expect(h.socket.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: 'start', lobbyRevision: 4 }),
    );
    h.remote.dispose();
  });

  it('buffers an early start and snapshot until the room authorizes their round', async () => {
    const h = await connected();
    const match = h.config('round-one');
    const snapshot = new Match(match).snapshot();
    h.receive({ type: 'started', config: match, snapshotHz: 20 });
    h.receive({ type: 'snapshot', snapshot, events: [] });
    expect(h.handlers.onStarted).not.toHaveBeenCalled();
    expect(h.handlers.onSnapshot).not.toHaveBeenCalled();
    h.receive({
      type: 'room',
      room: {
        ...h.room,
        phase: 'playing',
        started: true,
        roundId: match.matchId,
        lobbyRevision: 2,
      },
    });
    expect(h.handlers.onStarted).toHaveBeenCalledExactlyOnceWith(match, 'p1', 20);
    const received = vi.fn();
    const stop = h.remote.setSnapshotHandler(received, match.matchId);
    await Promise.resolve();
    expect(received).toHaveBeenCalledExactlyOnceWith(snapshot, []);
    stop();
    h.remote.dispose();
  });

  it('does not report a buffered finished round as ended until the room activates it', async () => {
    const h = await connected();
    const match = h.config('round-one');
    const snapshot = new Match(match).snapshot();
    snapshot.finished = true;
    snapshot.outcome.finished = true;
    h.receive({ type: 'started', config: match, snapshotHz: 20 });
    h.receive({ type: 'snapshot', snapshot, events: [] });
    h.receive({ type: 'ended', matchId: match.matchId });

    expect(h.handlers.onStarted).not.toHaveBeenCalled();
    expect(h.handlers.onEnded).not.toHaveBeenCalled();

    h.receive({
      type: 'room',
      room: {
        ...h.room,
        phase: 'playing',
        started: true,
        roundId: match.matchId,
        lobbyRevision: 2,
      },
    });
    expect(h.handlers.onStarted).toHaveBeenCalledExactlyOnceWith(match, 'p1', 20);
    expect(h.handlers.onEnded).toHaveBeenCalledExactlyOnceWith(match.matchId);
    h.receive({ type: 'ended', matchId: match.matchId });
    expect(h.handlers.onEnded).toHaveBeenCalledTimes(1);
    h.remote.dispose();
  });

  it('keeps a newer same-callback snapshot subscription independent from the old unsubscribe', async () => {
    const h = await connected();
    const match = h.config('round-one');
    h.start(match, 2);
    h.receive({ type: 'snapshot', snapshot: new Match(match).snapshot(), events: [] });
    const received = vi.fn();
    const stopOld = h.remote.setSnapshotHandler(received, match.matchId);
    const stopNew = h.remote.setSnapshotHandler(received, match.matchId);

    stopOld();
    await Promise.resolve();
    expect(received).toHaveBeenCalledTimes(1);

    h.receive({ type: 'snapshot', snapshot: new Match(match).snapshot(), events: [] });
    expect(received).toHaveBeenCalledTimes(2);
    stopNew();
    h.remote.dispose();
  });

  it('returns to the existing room and retires prior-round messages', async () => {
    const h = await connected();
    const first = h.config('round-one');
    h.start(first, 2);
    h.finish(first, 3);
    expect(h.handlers.onEnded).toHaveBeenCalledExactlyOnceWith(first.matchId);
    h.remote.returnToLobby(first.matchId);
    expect(h.socket.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: 'returnToLobby', matchId: first.matchId }),
    );
    expect(h.socket.close).not.toHaveBeenCalled();
    h.receive({ type: 'room', room: { ...h.room, lobbyRevision: 4 } });
    const second = h.config('round-two');
    h.start(second, 5);
    const received = vi.fn();
    h.remote.setSnapshotHandler(received, second.matchId);
    h.receive({ type: 'snapshot', snapshot: new Match(first).snapshot(), events: [] });
    h.receive({ type: 'started', config: first, snapshotHz: 20 });
    h.receive({ type: 'ended', matchId: first.matchId });
    h.receive({ type: 'scoreStatus', matchId: first.matchId, status: { state: 'unknown' } });
    expect(received).not.toHaveBeenCalled();
    expect(h.handlers.onEnded).toHaveBeenCalledTimes(1);
    expect(h.handlers.onScoreStatus).not.toHaveBeenCalled();
    expect(h.handlers.onStarted).toHaveBeenCalledTimes(2);
    h.receive({ type: 'snapshot', snapshot: new Match(second).snapshot(), events: [] });
    expect(received).toHaveBeenCalledTimes(1);
    h.remote.dispose();
  });

  it('cancels a queued cached-snapshot replay when the match is replaced', async () => {
    const h = await connected();
    const first = h.config('round-one');
    h.start(first, 2);
    h.receive({ type: 'snapshot', snapshot: new Match(first).snapshot(), events: [] });
    const staleConsumer = vi.fn();
    h.remote.setSnapshotHandler(staleConsumer, first.matchId);

    h.receive({ type: 'room', room: { ...h.room, lobbyRevision: 3 } });
    const second = h.config('round-two');
    h.start(second, 4);
    await Promise.resolve();

    expect(staleConsumer).not.toHaveBeenCalled();
    h.remote.dispose();
  });

  it('forwards aligned input metadata while keeping legacy calls unchanged', async () => {
    const h = await connected();
    const match = h.config('round-one');
    h.start(match, 2);
    h.socket.send.mockClear();
    h.remote.sendInput(['moveLeft', 'hardDrop', 'rotateCw'], match.matchId, ['keyboard', 'touch', 'gamepad']);
    h.remote.sendInput(['moveRight'], match.matchId);
    expect(h.socket.send.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
      {
        type: 'input', actions: ['moveLeft', 'hardDrop', 'rotateCw'],
        matchId: match.matchId, controlTypes: ['keyboard', 'touch', 'gamepad'],
      },
      { type: 'input', actions: ['moveRight'], matchId: match.matchId },
    ]);
    h.remote.dispose();
  });

  it('does not send metadata for empty, inactive, stale, or finished round input', async () => {
    const h = await connected();
    const match = h.config('round-one');
    h.socket.send.mockClear();
    h.remote.sendInput(['hardDrop'], match.matchId, ['touch']);
    h.start(match, 2);
    h.remote.sendInput([], match.matchId, []);
    h.remote.sendInput(['hardDrop'], 'another-round', ['gamepad']);
    h.finish(match, 3);
    h.remote.sendInput(['hardDrop'], match.matchId, ['keyboard']);
    expect(h.socket.send).not.toHaveBeenCalled();
    h.remote.dispose();
  });

  it('does not let an old input producer borrow a new round identity', async () => {
    const h = await connected();
    const first = h.config('round-one');
    h.start(first, 2);
    const oldSource = new RemoteMatchClient(h.remote, first.matchId, 20, { onSnapshot: vi.fn() });
    oldSource.send('p1', 'hardDrop', 'keyboard');
    h.finish(first, 3);
    h.receive({ type: 'room', room: { ...h.room, lobbyRevision: 4 } });
    const second = h.config('round-two');
    h.start(second, 5);
    const newSnapshot = vi.fn();
    const newSource = new RemoteMatchClient(h.remote, second.matchId, 20, {
      onSnapshot: newSnapshot,
    });
    oldSource.dispose();
    h.socket.send.mockClear();
    await Promise.resolve();
    expect(h.socket.send).not.toHaveBeenCalled();
    h.receive({ type: 'snapshot', snapshot: new Match(second).snapshot(), events: [] });
    expect(newSnapshot).toHaveBeenCalledTimes(1);
    newSource.send('p1', 'moveRight', 'gamepad');
    await Promise.resolve();
    expect(h.socket.send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: 'input', actions: ['moveRight'], matchId: second.matchId, controlTypes: ['gamepad'] }),
    );
    newSource.dispose();
    h.remote.dispose();
  });

  it('keeps the replacement socket live when an obsolete close event arrives', async () => {
    vi.useFakeTimers();
    const h = await connected();
    h.socket.close();
    await vi.advanceTimersByTimeAsync(500);
    const replacement = h.sockets[1];
    replacement.dispatchEvent(new Event('open'));
    expect(replacement.send).toHaveBeenCalledWith(
      expect.stringContaining('"resumeToken":"private-resume"'),
    );
    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: 'private-resume', room: h.room,
    }) }));
    vi.mocked(h.handlers.onConnectionChange).mockClear();
    h.socket.dispatchEvent(new Event('close'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.handlers.onConnectionChange).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(2);
    h.remote.dispose();
  });

  it.each([0, 0.5, 1])('jitters reconnects within the capped backoff (random: %s)', async (sample) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(sample);
    const current = await connected();
    for (const backoff of [500, 1_000, 2_000, 4_000, 8_000, 8_000]) {
      const before = current.sockets.length;
      current.sockets.at(-1)!.close();
      const delay = Math.round(backoff * (0.5 + sample * 0.5));
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(current.sockets).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(current.sockets).toHaveLength(before + 1);
      current.sockets.at(-1)!.dispatchEvent(new Event('open'));
      expect(current.sockets.at(-1)!.send).toHaveBeenCalledWith(expect.stringContaining('"resumeToken":"private-resume"'));
    }
    current.sockets.at(-1)!.close();
    current.remote.dispose();
    const before = current.sockets.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(current.sockets).toHaveLength(before);
  });

  it('cancels a reconnect timer when joining a replacement room', async () => {
    vi.useFakeTimers();
    const h = await connected();
    h.socket.close();
    h.remote.join('UVWXYZ', 'Ada');
    const replacement = await waitForSocket(h.sockets, 1);
    vi.mocked(h.handlers.onRoom).mockClear();
    vi.mocked(h.handlers.onConnectionChange).mockClear();
    h.receive({ type: 'room', room: { ...h.room, lobbyRevision: 99 } });
    h.socket.dispatchEvent(new Event('close'));
    expect(h.handlers.onRoom).not.toHaveBeenCalled();
    expect(h.handlers.onConnectionChange).not.toHaveBeenCalled();
    replacement.dispatchEvent(new Event('open'));
    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: 'next-resume',
      room: { ...h.room, code: 'UVWXYZ' },
    }) }));

    await vi.advanceTimersByTimeAsync(30_000);

    expect(h.sockets).toHaveLength(2);
    expect(replacement.send).toHaveBeenCalledWith(expect.stringContaining('"code":"UVWXYZ"'));
    h.remote.dispose();
  });

  it.each([10, NETWORK_PROTOCOL_VERSION + 1])('stops reconnecting on incompatible protocol %i', async (protocolVersion) => {
    vi.useFakeTimers();
    const h = await connected();
    h.receive({
      type: 'joined',
      protocolVersion,
      serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      playerId: 'p1',
      resumeToken: 'other',
      room: h.room,
    });
    expect(h.handlers.onError).toHaveBeenCalledWith(expect.stringContaining('incompatible'));
    expect(h.socket.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.sockets).toHaveLength(1);
  });

});

describe('returning to the foreground', () => {
  function visibility() {
    const target = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
    target.visibilityState = 'hidden';
    vi.stubGlobal('document', target);
    return () => {
      target.visibilityState = 'visible';
      target.dispatchEvent(new Event('visibilitychange'));
    };
  }

  it('reconnects at once instead of waiting for the backoff', async () => {
    setConnectivity('online', 'AdaGuest');
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const show = visibility();
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const remote = session();
    remote.join('ABCDEF', 'Ada');
    const first = await waitForSocket(sockets);
    first.dispatchEvent(new Event('open'));
    sendData(first, JSON.stringify(joinedMessage()));
    first.close();
    show();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ type: 'join', resumeToken: 'resume-token' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(2);
    remote.dispose();
  });

  it('replaces a socket that stays silent after the page returns, but keeps a live one', async () => {
    setConnectivity('online', 'AdaGuest');
    vi.useFakeTimers();
    const show = visibility();
    const sockets = fakeSockets();
    shardUrlFor.mockResolvedValue(endpoint('https://example.test'));
    const onConnectionChange = vi.fn();
    const remote = session({ onConnectionChange });
    remote.join('ABCDEF', 'Ada');
    const first = await waitForSocket(sockets);
    first.dispatchEvent(new Event('open'));
    sendData(first, JSON.stringify(joinedMessage()));

    show();
    await vi.advanceTimersByTimeAsync(1_000);
    sendData(first, JSON.stringify({ type: 'ping', id: 1 }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets).toHaveLength(1);
    expect(first.close).not.toHaveBeenCalled();

    show();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.close).toHaveBeenCalledOnce();
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new Event('open'));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ type: 'join', resumeToken: 'resume-token' });
    remote.dispose();
  });
});
