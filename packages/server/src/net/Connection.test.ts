import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { InputAction } from '@neonfall/core/engine/actions';
import {
  ANON_GUEST_PROTOCOL, GUEST_GAMER_TAG_PROTOCOL, MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION, shardOf,
  type ClientMessage, type RoomState, type ServerMessage,
} from '@neonfall/core/net';
import { Connection, HEARTBEAT_TIMEOUT_MS, type ConnectionDeps } from './Connection';
import { AuthenticationRequired, googleOwnerId, type AccountPrincipal } from '../auth/session';
import { ROOM_FIRST_JOIN_GRACE_MS, RoomRegistry } from '../rooms/RoomRegistry';
import { beginRound, finishThroughPort, readyPlayers, roomHarness } from '../rooms/testHelpers';

function harness(shardId = 0) {
  let counter = 0;
  let clock = 1000;

  const registry = new RoomRegistry({
    shardId,
    randomInt: (bound) => (counter * 7 + 3) % bound,
    token: () => `token-${counter++}`,
    now: () => clock,
  });

  const open = (
    verifyAccount?: ConnectionDeps['verifyAccount'],
    options: Pick<ConnectionDeps, 'protocolVersionRange' | 'downgradeServerMessage' | 'minimumRoomProtocol'> = {},
  ) => {
    const received: ServerMessage[] = [];
    const connection = new Connection({
      registry, now: () => clock, ...options, ...(verifyAccount ? { verifyAccount } : {}),
    }, (message) =>
      received.push(message),
    );

    return {
      connection,
      received,
      send: (message: ClientMessage) => connection.handle(message),
      last: <T extends ServerMessage['type']>(type: T) =>
        [...received].reverse().find((message) => message.type === type) as
          | Extract<ServerMessage, { type: T }>
          | undefined,
      errors: () => received.filter((message) => message.type === 'error'),
      rooms: () =>
        received
          .filter((message) => message.type === 'joined' || message.type === 'room')
          .map((message) => (message as { room: RoomState }).room),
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

describe('room resume preflight', () => {
  it('checks retained bearer proofs without allocating or mutating membership', () => {
    const { registry, open } = harness();
    const room = registry.create();
    const client = open();
    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008' });
    const joined = client.last('joined')!;
    const member = room.memberByToken(joined.resumeToken)!;
    const before = room.state();
    const sender = member.send;

    expect(registry.resumeStatus({ code: room.code, resumeToken: joined.resumeToken })).toBe(true);
    expect(registry.resumeStatus({ code: room.code, resumeToken: 'unknown-token' })).toBe(false);
    expect(registry.resumeStatus({ code: room.code, resumeToken: joined.resumeToken, resumeGeneration: 7 })).toBe(false);
    expect(registry.resumeStatus({ code: 'ABCDEF', resumeToken: joined.resumeToken })).toBe(false);
    expect(room.state()).toEqual(before);
    expect(member.send).toBe(sender);
    expect(member.connected).toBe(true);
    expect(registry.size).toBe(1);
  });
});

describe('lobby feedback validation', () => {
  it.each([
    { preset: undefined }, { preset: null }, { preset: 1 }, { preset: true }, { preset: [] },
    { preset: {} }, { preset: '' }, { preset: 'custom text' }, { preset: 'Hi!' },
    { playerId: 'p2' }, { name: 'Impersonated' }, { text: 'Any text' }, { recipient: 'p2' },
    { sentAt: 0 }, { resumeToken: 'private-token' }, { accountSessionId: 'private-session' },
  ])('rejects malformed or caller-controlled fields %j without broadcasting or spending the cooldown', (fields) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    readyPlayers(room);
    const before = room.state();
    const command = { type: 'lobbyFeedback' as const, preset: 'hi' as const, lobbyRevision: room.lobbyRevision };
    host.connection.handle({ ...command, ...fields });
    expect(host.last('error')?.code).toBe('badRequest');
    expect(guest.last('lobbyFeedback')).toBeUndefined();
    expect(room.state()).toEqual(before);
    host.send(command);
    expect(guest.last('lobbyFeedback')).toEqual({ ...command, playerId: host.member().id });
  });

  it('strips unknown fields before broadcasting a lobby preset', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const command = { type: 'lobbyFeedback', preset: 'hi', lobbyRevision: room.lobbyRevision, futureField: 'ignored' };
    host.connection.handle(command);
    expect(command).not.toHaveProperty('futureField');
    expect(host.last('error')).toBeUndefined();
    expect(guest.last('lobbyFeedback')).toEqual({ type: 'lobbyFeedback', preset: 'hi', lobbyRevision: room.lobbyRevision, playerId: 'p1' });
  });

  it('broadcasts only within the joined room, including verified accounts without private identity fields', async () => {
    const setup = harness();
    const room = setup.registry.create();
    const account = { ownerId: googleOwnerId('preset-owner'), sessionId: 'preset-session-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM', account: 'a'.repeat(22) };
    const host = setup.open(async () => account);
    host.send({ type: 'join', code: room.code, nickname: '', protocolVersion: NETWORK_PROTOCOL_VERSION, accountSessionId: account.sessionId });
    await vi.waitFor(() => expect(host.last('joined')).toBeDefined());
    const otherRoom = setup.registry.create();
    const other = setup.open();
    other.send({ type: 'join', code: otherRoom.code, nickname: 'Anon-10009', protocolVersion: NETWORK_PROTOCOL_VERSION });
    const command = { type: 'lobbyFeedback' as const, preset: 'goodGame' as const, lobbyRevision: room.lobbyRevision };
    host.send(command);
    expect(host.last('lobbyFeedback')).toEqual({ ...command, playerId: 'p1' });
    expect(other.last('lobbyFeedback')).toBeUndefined();
    expect(JSON.stringify(host.last('lobbyFeedback'))).not.toContain(account.ownerId);
    expect(JSON.stringify(host.last('lobbyFeedback'))).not.toContain(account.sessionId);
    setup.registry.delete(room.code);
    setup.registry.delete(otherRoom.code);
  });
});

describe('joining a room', () => {
  it('uses the injected protocol range and echoes the admitted client version', () => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open(undefined, { protocolVersionRange: { min: NETWORK_PROTOCOL_VERSION - 1, max: NETWORK_PROTOCOL_VERSION } });

    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10010' });

    expect(client.errors()).toEqual([]);
    expect(room.member('p1')?.protocolVersion).toBe(NETWORK_PROTOCOL_VERSION);
    expect(client.last('joined')).toMatchObject({
      protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
    });
  });

  it('admits the lower endpoint of an injected future range and echoes its version', () => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open(undefined, {
      protocolVersionRange: { min: NETWORK_PROTOCOL_VERSION, max: NETWORK_PROTOCOL_VERSION + 1 },
      minimumRoomProtocol: () => NETWORK_PROTOCOL_VERSION,
    });

    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10011' });

    expect(client.errors()).toEqual([]);
    expect(room.member('p1')?.protocolVersion).toBe(NETWORK_PROTOCOL_VERSION);
    expect(client.last('joined')).toMatchObject({ protocolVersion: NETWORK_PROTOCOL_VERSION });
  });

  it('downgrades targeted joined replies through the connection sender', () => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open(undefined, {
      downgradeServerMessage: (message) => {
        if (message.type !== 'joined') return message;
        return { ...message, room: { ...message.room, name: 'Adapted room' } };
      },
    });

    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10010' });

    expect(client.last('joined')).toMatchObject({ serverProtocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
      room: { name: 'Adapted room' } });
  });

  it.each([NETWORK_PROTOCOL_VERSION - 1, NETWORK_PROTOCOL_VERSION + 1])('rejects protocol %i outside the injected supported range', (protocolVersion) => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open(undefined, { protocolVersionRange: { min: NETWORK_PROTOCOL_VERSION, max: NETWORK_PROTOCOL_VERSION } });

    client.send({ type: 'join', protocolVersion, code: room.code, nickname: 'Unsupported client' });

    expect(client.last('error')).toMatchObject({
      code: 'versionMismatch', message: 'This client uses an incompatible network version. Reload to update.',
    });
    expect(room.playerCount).toBe(0);
  });

  it('refuses an otherwise supported client below a room minimum with refresh guidance', () => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open(undefined, {
      protocolVersionRange: { min: NETWORK_PROTOCOL_VERSION - 1, max: NETWORK_PROTOCOL_VERSION },
      minimumRoomProtocol: () => NETWORK_PROTOCOL_VERSION,
    });

    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION - 1, code: room.code, nickname: 'Current client' });

    expect(client.last('error')).toMatchObject({ code: 'versionMismatch', message: 'Refresh your client to join this room.' });
    expect(room.playerCount).toBe(0);
  });

  it('passes the joined client version through resume', () => {
    const setup = harness();
    const room = setup.registry.create();
    const options = { protocolVersionRange: { min: NETWORK_PROTOCOL_VERSION - 1, max: NETWORK_PROTOCOL_VERSION } } as const;
    const host = setup.open(undefined, options);
    const guest = setup.open(undefined, options);
    host.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004' });
    guest.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008' });
    const member = room.member('p2')!;
    const resumeToken = guest.last('joined')!.resumeToken;
    readyPlayers(room);
    beginRound(room);
    guest.connection.close();

    const refreshed = setup.open(undefined, options);
    refreshed.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008', resumeToken });

    expect(refreshed.last('joined')).toMatchObject({ type: 'joined', playerId: 'p2', protocolVersion: NETWORK_PROTOCOL_VERSION });
    expect(member.protocolVersion).toBe(NETWORK_PROTOCOL_VERSION);
  });

  it.each(['private', 'public'] as const)('allows the first host to join a new %s room across a sweep', (visibility) => {
    const setup = harness();
    const room = setup.registry.create(visibility);
    setup.advance(1);
    expect(setup.registry.sweep()).toBe(0);
    const host = setup.open();
    host.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004' });
    expect(host.errors()).toEqual([]);
    expect(host.last('joined')?.room.code).toBe(room.code);
    expect(setup.registry.get(room.code)).toBe(room);
    host.send({ type: 'leave' });
    expect(setup.registry.get(room.code)).toBeUndefined();
    expect(setup.registry.sweep()).toBe(0);
  });

  it.each(['private', 'public'] as const)('blocks a kicked verified account across fresh sessions in a %s room', async (visibility) => {
    const setup = harness();
    const room = setup.registry.create(visibility);
    const host = setup.open();
    const join = { type: 'join' as const, protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10012' };
    host.send({ ...join, nickname: 'Anon-10004', clientId: 'host-browser' });
    const account = { ownerId: googleOwnerId('blocked-owner'), sessionId: 'account-session-first', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM', account: 'a'.repeat(22) };
    const player = setup.open(async () => account);
    player.send({ ...join, accountSessionId: account.sessionId });
    await vi.waitFor(() => expect(player.last('joined')).toBeDefined());
    const token = player.last('joined')!.resumeToken;
    host.send({ type: 'kick', playerId: player.last('joined')!.playerId, lobbyRevision: room.lobbyRevision });
    const renewed = { ...account, sessionId: 'account-session-second' };
    const retry = setup.open(async () => renewed);
    retry.send({ ...join, nickname: 'Anon-10013', accountSessionId: renewed.sessionId });
    await vi.waitFor(() => expect(retry.last('error')?.code).toBe('kicked'));
    expect(retry.last('joined')).toBeUndefined();
    const resume = setup.open();
    resume.send({ ...join, resumeToken: token });
    expect(resume.last('error')?.code).toBe('kicked');
    const other = setup.open(async () => ({ ...renewed, ownerId: googleOwnerId('another-owner') }));
    other.send({ ...join, accountSessionId: renewed.sessionId });
    await vi.waitFor(() => expect(other.last('joined')).toBeDefined());
    expect(JSON.stringify(room.publicSummary())).not.toContain(account.ownerId);
    setup.registry.delete(room.code);
    expect(room.isBlocked(account.ownerId, token)).toBe(false);
  });

  it.each(['auto', 'watch', null, true, {}, []])('rejects malformed explicit admission role %s', (role) => {
    const { room, connect } = roomHarness();
    const client = connect();
    client.connection.handle({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Player', role });
    expect(client.last('error')?.code).toBe('badRequest');
    expect(room.playerCount).toBe(0);
  });

  it('binds a verified account privately and requires its session to resume', async () => {
    const setup = harness();
    const room = setup.registry.create();
    const account = { ownerId: googleOwnerId('server-verified'), sessionId: 'account-session-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM', account: 'a'.repeat(22) };
    const verify = vi.fn(async () => account);
    const first = setup.open(verify);
    const join = { type: 'join' as const, protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Public nickname', accountSessionId: account.sessionId, rotationMode: 'stable' as const };
    first.send(join);
    await vi.waitFor(() => expect(first.last('joined')).toBeDefined());
    const member = room.member(first.last('joined')!.playerId)!;
    expect(member.clientId).toBe(account.ownerId);
    expect(member.leaderboardName).toBe(account.leaderboardName);
    expect(member.name).toBe(account.leaderboardName);
    expect(member.rotationMode).toBe('stable');
    expect(JSON.stringify(first.received)).not.toContain(account.ownerId);
    expect(JSON.stringify(first.received)).not.toContain(account.sessionId);
    expect(JSON.stringify(first.received)).not.toContain('leaderboardName');
    const resumeToken = first.last('joined')!.resumeToken;
    const guest = setup.open();
    guest.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Guest', resumeToken });
    expect(guest.last('error')?.code).toBe('authenticationRequired');
    const other = setup.open(async () => ({ ...account, ownerId: googleOwnerId('another') }));
    other.send({ ...join, resumeToken });
    await vi.waitFor(() => expect(other.last('error')?.code).toBe('authenticationRequired'));
    const resumed = setup.open(verify);
    resumed.send({ ...join, resumeToken });
    await vi.waitFor(() => expect(resumed.last('joined')?.playerId).toBe(member.id));
    first.connection.close();
    expect(member.connected).toBe(true);
  });

  it('ignores a forged nickname when the account supplies its gamer tag', async () => {
    const setup = harness();
    const room = setup.registry.create();
    const account = {
      ownerId: googleOwnerId('filtered-profile'), sessionId: 'account-session-12345',
      expiresAt: Date.now() + 60_000, leaderboardName: 'Pixel_Owl', account: 'a'.repeat(22),
    };
    const client = setup.open(async () => account);
    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
      nickname: 'porn', accountSessionId: account.sessionId });
    await vi.waitFor(() => expect(client.last('joined')).toBeDefined());
    expect(client.last('joined')?.room.players[0]?.name).toBe(account.leaderboardName);
    expect(room.member(client.last('joined')!.playerId)?.leaderboardName).toBe(account.leaderboardName);
    expect(client.errors()).toEqual([]);
  });

  it('rejects spoofed or mixed identity and ignores verification after leaving', async () => {
    const setup = harness();
    const room = setup.registry.create();
    let complete!: (account: AccountPrincipal) => void;
    const verify = vi.fn(() => new Promise<AccountPrincipal>(resolve => { complete = resolve; }));
    const client = setup.open(verify);
    const join = { type: 'join' as const, protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Player' };
    client.send({ ...join, clientId: 'acct:forged' });
    expect(client.last('error')?.code).toBe('badRequest');
    client.send({ ...join, clientId: 'guest', accountSessionId: 'account-session-12345' });
    expect(client.last('error')?.code).toBe('badRequest');
    client.send({ ...join, accountSessionId: 'account-session-12345' });
    client.send({ ...join, accountSessionId: 'account-session-12345' });
    expect(verify).toHaveBeenCalledTimes(1);
    client.send({ type: 'leave' });
    complete({ ownerId: googleOwnerId('server'), sessionId: 'account-session-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM', account: 'a'.repeat(22) });
    await Promise.resolve();
    expect(room.playerCount).toBe(0);
    expect(client.last('joined')).toBeUndefined();
  });

  it('revalidates the original account on new-round start without applying auth to guest joins', async () => {
    const setup = harness();
    const room = setup.registry.create();
    onTestFinished(() => setup.registry.delete(room.code));
    const account = { ownerId: googleOwnerId('server-verified'), sessionId: 'account-session-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM', account: 'a'.repeat(22) };
    const verify = vi.fn(async () => account);
    const host = setup.open(verify);
    host.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Host', accountSessionId: account.sessionId });
    await vi.waitFor(() => expect(host.last('joined')).toBeDefined());
    const guest = setup.open(verify);
    guest.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008', clientId: 'guest' });
    expect(guest.last('joined')).toBeDefined();
    expect(verify).toHaveBeenCalledTimes(1);
    readyPlayers(room);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('authenticationRequired');
    verify.mockRejectedValueOnce(new AuthenticationRequired());
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision, accountSessionId: account.sessionId });
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2));
    expect(room.phase).toBe('lobby');
    await Promise.resolve();
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision, accountSessionId: account.sessionId });
    await vi.waitFor(() => expect(room.phase).toBe('playing'));
  });

  it.each([undefined, 'srs', 'stable'] as const)('accepts and applies rotation preference %s', (rotationMode) => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open();
    client.send({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10012',
      ...(rotationMode === undefined ? {} : { rotationMode }),
    });
    expect(client.last('joined')).toBeDefined();
    expect(room.buildConfig().boards[0].players[0].config?.rotationMode).toBe(rotationMode ?? 'srs');
  });

  it.each(['other', null, true, 1, {}, []])('rejects malformed rotation preference %s before joining', (rotationMode) => {
    const { room, connect } = roomHarness();
    const client = connect();
    client.connection.handle({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Player', rotationMode,
    });
    expect(client.last('error')?.code).toBe('badRequest');
    expect(room.playerCount).toBe(0);
  });

  // Older admitted pages may still join unnamed; current guests must bring a dealt Anon tag.
  const legacyGuests = ANON_GUEST_PROTOCOL - 1 >= MIN_NETWORK_PROTOCOL_VERSION;

  it.runIf(legacyGuests)('assigns distinct default names to older unnamed pages and keeps them when resuming', () => {
    const setup = harness();
    const room = setup.registry.create();
    const protocolVersion = ANON_GUEST_PROTOCOL - 1;
    const first = setup.open();
    first.send({ type: 'join', protocolVersion, code: room.code, nickname: '' });
    const second = setup.open();
    second.send({ type: 'join', protocolVersion, code: room.code, nickname: '  ' });
    expect(second.last('joined')?.room.players.map((player) => player.name)).toEqual(['P1', 'P2']);
    const joined = second.last('joined')!;
    const resumed = setup.open();
    resumed.send({ type: 'join', protocolVersion, code: room.code, nickname: '', resumeToken: joined.resumeToken });
    expect(resumed.last('joined')?.room.players.find((player) => player.id === joined.playerId)?.name).toBe('P2');
  });

  it.runIf(legacyGuests)('assigns unique automatic names across older unnamed players and spectators', () => {
    const setup = harness();
    const room = setup.registry.create();
    for (let index = 0; index < 7; index++) {
      setup.open().send({ type: 'join', protocolVersion: ANON_GUEST_PROTOCOL - 1, code: room.code, nickname: '' });
    }
    expect(room.state().players.map((player) => player.name)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7']);
    expect(room.state().players.at(-1)?.spectator).toBe(true);
  });

  it('assigns a seat and reports the roster back', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });

    const joined = alice.last('joined');
    expect(joined?.playerId).toBe('p1');
    expect(joined?.room.players.map((player) => player.name)).toEqual(['Anon-10005']);
    expect(joined?.room.players[0]?.host).toBe(true);
  });

  it('tells everyone already in the room when someone else arrives', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    const bob = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });

    const seenByAlice = alice.rooms().at(-1);
    expect(seenByAlice?.players.map((player) => player.name)).toEqual(['Anon-10005', 'Anon-10006']);
    expect(seenByAlice?.players[1]?.host).toBe(false);
  });

  it('accepts a code however it was typed', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: ` ${room.code.toLowerCase()} `, nickname: 'Anon-10005' });
    expect(alice.last('joined')).toBeDefined();
  });

  it('rejects an unknown code', () => {
    const h = harness();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: 'AZZZZZ', nickname: 'Anon-10005' });
    expect(alice.errors()[0]?.code).toBe('roomNotFound');
  });

  it('turns away a code belonging to another shard', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    // Same room, but the code rewritten as if it were minted by shard 1.
    const elsewhere = `B${room.code.slice(1)}`;
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: elsewhere, nickname: 'Anon-10005' });

    expect(alice.errors()[0]?.code).toBe('wrongShard');
  });

  it('mints codes that name its own shard', () => {
    const h = harness(3);
    const room = h.registry.create();
    expect(shardOf(room.code)).toBe(3);

    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    expect(alice.last('joined')).toBeDefined();
  });

  it('rejects a name that is only punctuation', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();

    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: '<<>>' });
    expect(alice.errors()[0]?.code).toBe('badNickname');
  });

  it.each(['player', 'spectator'] as const)('rejects inappropriate %s names before creating a membership', (role) => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open();
    const join = { type: 'join' as const, protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, role };
    client.send({ ...join, nickname: 'porn' });
    expect(client.last('error')).toMatchObject({ code: 'badNickname', message: 'Please choose another gamer tag.' });
    expect(client.last('joined')).toBeUndefined();
    expect(room.state().players).toHaveLength(0);
    client.send({ ...join, nickname: 'Anon-10014' });
    expect(client.last('joined')?.room.players[0]?.name).toBe('Anon-10014');
  });

  it.each(['', '  ', 'Ada Lovelace', 'Ada', 'Guest', 'player', 'Zoë_Tag', 'ABCDEFGHIJK', 'AdaGuest', 'Sexton', 'anon-12345',
    'Anon-1234', 'Anon-123456', ' Anon-12345', 'Anon_12345', 'Anon-45500'])(
    'admits current guests only under a dealt Anon tag, refusing %j', (nickname) => {
      const setup = harness();
      const room = setup.registry.create();
      const client = setup.open();
      client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname });
      expect(client.last('error')).toMatchObject({ code: 'badNickname' });
      expect(room.state().players).toHaveLength(0);
    });

  it.each(['player', 'spectator'] as const)('admits a current %s guest under a dealt Anon tag', (role) => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open();
    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-04217', role });
    expect(client.last('joined')?.room.players[0]).toMatchObject({ name: 'Anon-04217', spectator: role === 'spectator' });
  });

  it.runIf(legacyGuests)('keeps the gamer tag rule for older admitted pages until MIN reaches the Anon cutoff', () => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open();
    const join = { type: 'join' as const, protocolVersion: ANON_GUEST_PROTOCOL - 1, code: room.code };
    client.send({ ...join, nickname: 'porn' });
    expect(client.last('error')?.code).toBe('badNickname');
    client.send({ ...join, nickname: 'Sexton' });
    expect(client.last('joined')?.room.players[0]?.name).toBe('Sexton');
  });

  it('enforces gamer tags on the oldest admitted protocol', () => {
    expect(MIN_NETWORK_PROTOCOL_VERSION).toBeGreaterThanOrEqual(GUEST_GAMER_TAG_PROTOCOL);
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open();
    client.send({ type: 'join', protocolVersion: MIN_NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Ada Lovelace' });
    expect(client.last('error')?.code).toBe('badNickname');
    expect(client.last('joined')).toBeUndefined();
  });

  it('keeps duplicate names apart', () => {
    const h = harness();
    const room = h.registry.create();
    h.open().send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10015' });
    const second = h.open();
    second.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10015' });

    expect(second.last('joined')?.room.players.map((player) => player.name)).toEqual([
      'Anon-10015',
      'Anon-10015 2',
    ]);
  });

  it.each(['player', 'spectator'] as const)('rejects legacy free-form names for admitted %s joins', (role) => {
    const setup = harness();
    const room = setup.registry.create();
    const nickname = 'A'.repeat(14) + ' Asset';
    const join = { type: 'join' as const, protocolVersion: MIN_NETWORK_PROTOCOL_VERSION, code: room.code, nickname };
    const client = setup.open();
    client.send({ ...join, role });
    expect(client.last('error')?.code).toBe('badNickname');
    expect(client.last('joined')).toBeUndefined();
  });

  it('seats six, then takes the seventh as a spectator', () => {
    const h = harness();
    const room = h.registry.create();
    for (let seat = 0; seat < 6; seat++) {
      h.open().send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: `Anon-3000${seat}` });
    }

    const fifth = h.open();
    fifth.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10016' });

    expect(fifth.errors()).toEqual([]);
    expect(fifth.last('joined')?.room.players.find((p) => p.name === 'Anon-10016')?.spectator).toBe(true);
    expect(room.playerCount).toBe(6);
  });

  it('refuses a sixth spectator', () => {
    const h = harness();
    const room = h.registry.create();
    for (let seat = 0; seat < 6; seat++) {
      h.open().send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: `Anon-3000${seat}` });
    }
    for (let i = 0; i < 5; i++) {
      h.open().send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: `Anon-3100${i}` });
    }

    const extra = h.open();
    extra.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10017' });
    expect(extra.errors()[0]?.code).toBe('roomFull');
  });
});

describe('forward-compatible client fields', () => {
  it('strips unknown join, configure, and input fields before they reach room state', () => {
    const { room, open, connect } = roomHarness();
    const host = connect();
    const join = { type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004', futureJoin: true };
    host.connection.handle(join);
    expect(host.last('joined')).toBeDefined();
    expect(join).not.toHaveProperty('futureJoin');

    const guest = open('Anon-10008');
    guest.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008' });
    const configure = {
      type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'coop', gameMode: 'marathon', extended: true, powers: false, futureRule: 'ignored' },
      futureConfigure: true,
    };
    host.connection.handle(configure);
    expect(configure).not.toHaveProperty('futureConfigure');
    expect(configure.settings).not.toHaveProperty('futureRule');
    expect(room.state()).toMatchObject({ matchMode: 'coop', extended: true });
    expect(room.state()).not.toHaveProperty('futureRule');

    readyPlayers(room);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    const input = { type: 'input', matchId: room.roundId!, actions: ['moveLeft'], futureInput: 'ignored' };
    host.connection.handle(input);
    expect(input).not.toHaveProperty('futureInput');
    expect(host.last('error')).toBeUndefined();
    room.dispose();
  });
});

describe('host authority', () => {
  it('lets the host change the match settings', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });

    alice.send({
      type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'coop', gameMode: 'sprint', extended: true, powers: false },
    });

    const state = alice.rooms().at(-1);
    expect(state?.matchMode).toBe('coop');
    expect(state?.gameMode).toBe('sprint');
    expect(state?.extended).toBe(true);
  });

  it('refuses settings changes from anyone else', () => {
    const h = harness();
    const room = h.registry.create();
    h.open().send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });

    bob.send({
      type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'coop', gameMode: 'sprint', extended: true, powers: false },
    });

    expect(bob.errors()[0]?.code).toBe('notHost');
  });

  it('refuses a start from anyone else', () => {
    const h = harness();
    const room = h.registry.create();
    h.open().send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });

    bob.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(bob.errors()[0]?.code).toBe('notHost');
    expect(room.started).toBe(false);
  });

  it('closes the room rather than handing the host role on when the host leaves the lobby', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });

    alice.send({ type: 'leave' });

    expect(h.registry.get(room.code)).toBeUndefined();
    expect(bob.last('error')).toMatchObject({ code: 'roomNotFound', message: 'The host left the lobby. This room is closed.' });
    expect(bob.rooms().some((state) => state.players.some((player) => player.name === 'Anon-10006' && player.host))).toBe(false);
    bob.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(bob.errors().at(-1)?.code).toBe('badRequest');
    expect(room.started).toBe(false);
  });
});

describe('spectators', () => {
  function room4() {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    return { h, room, alice, bob };
  }

  it('never gives a spectator a board', () => {
    const { room, bob } = room4();
    const bobId = bob.last('joined')!.playerId;

    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: bobId, spectator: true });
    expect(room.playerCount).toBe(1);

    const config = room.buildConfig();
    const seats = config.boards.flatMap((board) => board.players.map((player) => player.id));
    expect(seats).not.toContain(bobId);
    expect(seats).toHaveLength(1);
  });

  it('lets a spectator take a seat again', () => {
    const { room, alice, bob } = room4();
    const joined = bob.last('joined')!;
    const bobId = joined.playerId;

    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: bobId, spectator: true });
    expect(room.playerCount).toBe(1);

    const watching = alice.rooms().at(-1)!.players.find((p) => p.name === 'Anon-10006')!;
    expect(bob.last('joined')).toMatchObject({
      playerId: watching.id,
      resumeToken: joined.resumeToken,
    });
    expect(alice.received.some((message) =>
      message.type === 'joined' && message.resumeToken === joined.resumeToken,
    )).toBe(false);
    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: watching.id, spectator: false });
    expect(room.playerCount).toBe(2);
    expect(bob.last('joined')).toMatchObject({
      playerId: bobId,
      resumeToken: joined.resumeToken,
    });
  });

  it('refuses to move anyone else, even for the host', () => {
    const { room, alice, bob } = room4();
    const aliceId = alice.last('joined')!.playerId;
    const bobId = bob.last('joined')!.playerId;

    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: aliceId, spectator: true });
    expect(bob.errors()[0]?.code).toBe('badRequest');
    alice.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: bobId, spectator: true });
    expect(alice.errors()[0]?.code).toBe('badRequest');
    expect(room.playerCount).toBe(2);
  });

  it('refuses to sideline the host, who must always be playing', () => {
    const { room, alice } = room4();
    const aliceId = alice.last('joined')!.playerId;

    alice.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: aliceId, spectator: true });
    expect(alice.errors()[0]?.code).toBe('badRequest');
  });

  it('refuses once the match is under way, when boards already exist', () => {
    const { room, alice, bob } = room4();
    const bobId = bob.last('joined')!.playerId;
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: bobId, spectator: true });
    expect(bob.errors()[0]?.code).toBe('roomStarted');

    room.dispose();
  });

  it('passes the host role to a player rather than a watcher during a round', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    const cara = h.open();
    cara.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10018' });

    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: bob.last('joined')!.playerId, spectator: true });
    beginRound(room);
    alice.send({ type: 'leave' });

    const roster = cara.rooms().at(-1)!.players;
    const host = roster.find((player) => player.host)!;
    expect(host.name).toBe('Anon-10018');
    expect(host.spectator).toBe(false);
    room.dispose();
  });
});

describe('who an input can move', () => {
  /** Records the seat every action is credited to, whoever sent it. */
  function playing() {
    const h = harness();
    const room = h.registry.create();
    const credited: Array<{ playerId: string; actions: string[] }> = [];
    const enqueue = room.enqueue.bind(room);
    room.enqueue = (playerId, actions, matchId) => {
      credited.push({ playerId, actions: [...actions] });
      return enqueue(playerId, actions, matchId);
    };

    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    return { h, room, alice, bob, credited };
  }

  it('credits the seat the socket holds, not the one the message claims', () => {
    const { room, alice, bob, credited } = playing();
    const aliceId = alice.last('joined')!.playerId;
    const bobId = bob.last('joined')!.playerId;

    // A tampered client naming someone else's seat is the whole worry here.
    bob.send({
      type: 'input', matchId: room.roundId!,
      actions: ['moveLeft'],
      playerId: aliceId,
    } as unknown as ClientMessage);

    expect(credited).toEqual([{ playerId: bobId, actions: ['moveLeft'] }]);
    room.dispose();
  });

  it('takes nothing at all from a watcher', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });

    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: bob.last('joined')!.playerId, spectator: true });
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    const watcher = bob.last('joined')!.playerId;

    expect(() => bob.send({ type: 'input', matchId: room.roundId!, actions: ['hardDrop'] })).not.toThrow();

    // The match holds no board under that id, so the action has nowhere to land.
    const seats = room.matchConfig?.boards.flatMap((board) =>
      board.players.map((player) => player.id),
    );
    expect(seats).not.toContain(watcher);
    room.dispose();
  });
});

describe('connection membership after role changes and reconnection', () => {
  function lobby() {
    const h = harness();
    const room = h.registry.create();
    onTestFinished(() => room.dispose());
    const alice = h.open();
    const bob = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    return { h, room, alice, bob };
  }

  function reassignedSeat() {
    const state = lobby();
    const { h, room, bob } = state;
    const previousId = bob.last('joined')!.playerId;
    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: previousId, spectator: true });
    const watcher = room.state().players.find((player) => player.name === 'Anon-10006')!;
    const cara = h.open();
    cara.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10018' });
    expect(cara.last('joined')!.playerId).toBe(previousId);
    return { ...state, cara, watcher };
  }

  it('rejects spectator input even when another player holds their former seat', () => {
    const { room, alice, bob, cara } = reassignedSeat();
    const enqueue = vi.spyOn(room, 'enqueue');
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    bob.send({ type: 'input', matchId: room.roundId!, actions: ['hardDrop'] });

    expect(bob.errors().at(-1)?.code).toBe('badRequest');
    expect(enqueue).not.toHaveBeenCalled();
    cara.send({ type: 'input', matchId: room.roundId!, actions: ['hardDrop'] });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(cara.last('joined')!.playerId, ['hardDrop'], room.roundId, undefined);
  });

  it('uses the new seat when a spectator returns to play', () => {
    const { room, alice, bob, cara, watcher } = reassignedSeat();
    bob.send({ type: 'spectate', lobbyRevision: room.lobbyRevision, playerId: watcher.id, spectator: false });
    const currentId = room.state().players.find((player) => player.name === 'Anon-10006')!.id;
    expect(currentId).not.toBe(cara.last('joined')!.playerId);
    expect(bob.last('joined')!.playerId).toBe(currentId);
    const enqueue = vi.spyOn(room, 'enqueue');
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    bob.send({ type: 'input', matchId: room.roundId!, actions: ['moveLeft', 'hardDrop'] });

    expect(bob.errors()).toEqual([]);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(currentId, ['moveLeft', 'hardDrop'], room.roundId, undefined);
  });

  it('does not give a spectator the host permissions of their replacement', () => {
    const { room, alice, bob, cara } = reassignedSeat();
    beginRound(room);
    finishThroughPort(room);
    alice.send({ type: 'leave' });
    cara.send({ type: 'returnToLobby', matchId: room.roundId! });
    const settings = { matchMode: 'coop', gameMode: 'sprint', extended: true, powers: false } as const;

    bob.send({ type: 'configure', lobbyRevision: room.lobbyRevision, settings });

    expect(bob.errors().at(-1)?.code).toBe('notHost');
    expect(room.state().gameMode).toBe('marathon');
    cara.send({ type: 'configure', lobbyRevision: room.lobbyRevision, settings });
    expect(cara.errors()).toEqual([]);
    expect(room.state()).toMatchObject(settings);
  });

  it('updates and disconnects the current member without touching a reused seat', () => {
    const { h, room, bob, cara, watcher } = reassignedSeat();
    const replacementId = cara.last('joined')!.playerId;

    bob.send({ type: 'ready', lobbyRevision: room.lobbyRevision, ready: true });
    expect(bob.errors().at(-1)?.code).toBe('badRequest');
    expect(room.member(watcher.id)?.ready).toBe(false);
    expect(room.member(replacementId)?.ready).toBe(false);

    bob.connection.heartbeat();
    h.advance(75);
    bob.send({ type: 'pong', id: bob.last('ping')!.id });
    expect(room.member(watcher.id)?.ping).toBe(75);
    expect(room.member(replacementId)?.ping).toBeNull();

    bob.connection.close();
    expect(room.member(watcher.id)).toBeUndefined();
    expect(room.member(replacementId)?.connected).toBe(true);
  });

  it('does not reuse heartbeat identities or accept an old pong after rejoining', () => {
    const h = harness();
    const room = h.registry.create();
    const client = h.open();
    const join = { type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' } as const;
    h.open().send({ ...join, nickname: 'Anon-10004' });
    client.send(join);
    client.connection.heartbeat();
    const oldPing = client.last('ping')!.id;
    client.send({ type: 'leave' });
    client.send(join);
    const member = room.member(client.last('joined')!.playerId)!;
    client.send({ type: 'pong', id: oldPing });
    expect(member.ping).toBeNull();

    client.connection.heartbeat();
    const currentPing = client.last('ping')!.id;
    expect(currentPing).not.toBe(oldPing);
    h.advance(40);
    client.send({ type: 'pong', id: oldPing });
    expect(member.ping).toBeNull();
    client.send({ type: 'pong', id: currentPing });
    expect(member.ping).toBe(40);
  });

  const commands: ClientMessage[] = [
    { type: 'configure', lobbyRevision: 0, settings: { matchMode: 'coop', gameMode: 'sprint', extended: true, powers: false } },
    { type: 'ready', lobbyRevision: 0, ready: true },
    { type: 'spectate', lobbyRevision: 0, playerId: 'p2', spectator: true },
    { type: 'addBot', lobbyRevision: 0, difficulty: 'easy' },
    { type: 'removeBot', lobbyRevision: 0, playerId: 'p2' },
    { type: 'start', lobbyRevision: 0 },
    { type: 'input', matchId: 'previous-round', actions: ['hardDrop'] },
    { type: 'returnToLobby', matchId: 'previous-round' },
    { type: 'pong', id: 1 },
  ];

  it.each(commands)('rejects $type from a connection replaced by a resume', (command) => {
    const { h, room, alice } = lobby();
    const resumed = h.open();
    resumed.send({
      type: 'join',
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      code: room.code,
      nickname: 'Anon-10005',
      resumeToken: alice.last('joined')!.resumeToken,
    });
    const before = room.state();

    alice.send(command);

    expect(alice.errors().at(-1)?.code).toBe('badRequest');
    expect(room.state()).toEqual(before);
  });

  it('keeps the resumed lobby member when the old connection closes', () => {
    const { h, room, alice } = lobby();
    const joined = alice.last('joined')!;
    const resumed = h.open();
    resumed.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005', resumeToken: joined.resumeToken });

    alice.connection.close();

    expect(room.member(joined.playerId)).toMatchObject({ name: 'Anon-10005', connected: true, host: true });
    resumed.send({
      type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'coop', gameMode: 'sprint', extended: true, powers: false },
    });
    expect(resumed.errors()).toEqual([]);
    expect(room.state().gameMode).toBe('sprint');
  });

  it('keeps only the resumed connection authoritative during a match', () => {
    const { h, room, alice, bob } = lobby();
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    const joined = bob.last('joined')!;
    const resumed = h.open();
    resumed.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006', resumeToken: joined.resumeToken });
    const enqueue = vi.spyOn(room, 'enqueue');

    bob.send({ type: 'input', matchId: room.roundId!, actions: ['hardDrop'] });
    expect(bob.errors().at(-1)?.code).toBe('badRequest');
    expect(enqueue).not.toHaveBeenCalled();
    bob.connection.close();
    expect(room.member(joined.playerId)?.connected).toBe(true);

    resumed.send({ type: 'input', matchId: room.roundId!, actions: ['moveRight'] });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(joined.playerId, ['moveRight'], room.roundId, undefined);
    expect(resumed.errors()).toEqual([]);
    resumed.connection.close();
    expect(room.member(joined.playerId)?.connected).toBe(false);
  });

  it('does not confuse connections that share a transport callback', () => {
    const h = harness();
    const room = h.registry.create();
    const send = vi.fn<(message: ServerMessage) => void>();
    const first = new Connection({ registry: h.registry, now: () => 1000 }, send);
    const second = new Connection({ registry: h.registry, now: () => 1000 }, send);
    first.handle({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    second.handle({
      type: 'join',
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      code: room.code,
      nickname: 'Anon-10005',
      resumeToken: room.member('p1')!.resumeToken,
    });

    first.handle({ type: 'ready', lobbyRevision: room.lobbyRevision, ready: true });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', code: 'badRequest' }));
    first.close();
    expect(room.member('p1')).toMatchObject({ connected: true, ready: false });
    second.handle({ type: 'ready', lobbyRevision: room.lobbyRevision, ready: true });
    expect(room.member('p1')?.ready).toBe(true);
  });
});

describe('heartbeat deadlines', () => {
  it('retains one outstanding ping and expires it at the deadline even after a late pong', () => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open();
    expect(client.connection.joined).toBe(false);
    expect(client.connection.heartbeat()).toBe(false);
    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10012' });
    expect(client.connection.joined).toBe(true);
    expect(client.connection.heartbeat()).toBe(true);
    const ping = client.last('ping')!;
    setup.advance(HEARTBEAT_TIMEOUT_MS - 1);
    expect(client.connection.heartbeat()).toBe(true);
    expect(client.received.filter((message) => message.type === 'ping')).toEqual([ping]);
    setup.advance(1);
    client.send({ type: 'pong', id: ping.id });
    expect(room.member('p1')?.ping).toBeNull();
    expect(client.connection.heartbeat()).toBe(false);
  });

  it('accepts a matching timely pong once without allowing old replies to extend the next deadline', () => {
    const setup = harness();
    const room = setup.registry.create();
    const client = setup.open();
    client.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10012' });
    client.connection.heartbeat();
    const first = client.last('ping')!.id;
    setup.advance(75);
    client.send({ type: 'pong', id: first });
    expect(room.member('p1')?.ping).toBe(75);
    setup.advance(75);
    client.send({ type: 'pong', id: first });
    expect(room.member('p1')?.ping).toBe(75);
    expect(client.connection.heartbeat()).toBe(true);
    expect(client.last('ping')!.id).not.toBe(first);
    setup.advance(HEARTBEAT_TIMEOUT_MS);
    client.send({ type: 'pong', id: first });
    expect(client.connection.heartbeat()).toBe(false);
  });

  it('does not let a replaced socket retain ownership or disconnect the resumed membership', () => {
    const setup = harness();
    const room = setup.registry.create();
    const first = setup.open();
    const join = { type: 'join' as const, protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10012' };
    first.send(join);
    const resumed = setup.open();
    resumed.send({ ...join, resumeToken: first.last('joined')!.resumeToken });
    expect(first.connection.joined).toBe(false);
    expect(first.connection.heartbeat()).toBe(false);
    first.connection.close();
    expect(resumed.connection.joined).toBe(true);
    expect(resumed.connection.heartbeat()).toBe(true);
  });
});

describe('room lifecycle', () => {
  it('lists capacity-compatible rooms without building room snapshots', () => {
    const scenario = harness();
    const rooms = (['private', 'public', 'public'] as const).map((visibility, index) => {
      const room = scenario.registry.create(visibility, index === 2 ? 2 : 6);
      onTestFinished(() => room.dispose());
      const member = scenario.open();
      member.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10019' });
      expect(member.errors()).toEqual([]);
      vi.spyOn(room, 'state').mockImplementation(() => { throw new Error('Directory reads must not build room state.'); });
      return room;
    });

    expect(scenario.registry.publicRooms(NETWORK_PROTOCOL_VERSION).map((room) => [room.code, room.maxPlayers]))
      .toEqual([[rooms[1].code, 6], [rooms[2].code, 2]]);
    expect(scenario.registry.publicRooms(MIN_NETWORK_PROTOCOL_VERSION).map((room) => room.code))
      .toEqual([rooms[1].code, rooms[2].code]);
    expect(scenario.registry.publicRooms(MIN_NETWORK_PROTOCOL_VERSION - 1)).toEqual([]);
  });

  it('takes someone arriving mid-match as a spectator, and catches them up', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    const late = h.open();
    late.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10016' });

    expect(late.errors()).toEqual([]);
    expect(late.last('joined')?.room.players.find((p) => p.name === 'Anon-10016')?.spectator).toBe(true);
    // The one-off `started` has already gone out, so it has to be replayed.
    expect(late.last('started')?.config.matchId).toBe(room.roundId);
    // Catching a watcher up must not hand them the seed either.
    expect(late.last('started')?.config.seed).toBe(0);

    room.dispose();
  });

  it.each(['private', 'public'] as const)('bounds the first-join grace of an unoccupied %s room', (visibility) => {
    const h = harness();
    const room = h.registry.create(visibility);
    expect(h.registry.size).toBe(1);

    expect(h.registry.sweep()).toBe(0);
    h.advance(ROOM_FIRST_JOIN_GRACE_MS - 1);
    expect(h.registry.sweep()).toBe(0);
    expect(h.registry.get(room.code)).toBe(room);
    expect(h.registry.publicRooms()).toEqual([]);
    h.advance(1);
    expect(h.registry.sweep()).toBe(1);
    expect(h.registry.size).toBe(0);
    const late = h.open();
    late.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10016' });
    expect(late.last('error')?.code).toBe('roomNotFound');
    expect(late.last('joined')).toBeUndefined();
  });

  it('ignores input from a connection with no seat', () => {
    const h = harness();
    const stranger = h.open();
    expect(() => stranger.send({ type: 'input', matchId: 'missing-round', actions: ['hardDrop'] })).not.toThrow();
  });
});

describe('input control metadata validation', () => {
  function playing() {
    const h = roomHarness();
    const host = h.open('Anon-10004');
    h.room.join('Watcher', () => {}, true);
    beginRound(h.room);
    return { ...h, host, matchId: h.room.roundId! };
  }

  it.each([
    { label: 'explicit undefined', controlTypes: undefined },
    { label: 'null', controlTypes: null },
    { label: 'string', controlTypes: 'keyboard' },
    { label: 'object', controlTypes: { 0: 'touch', length: 1 } },
    { label: 'empty array', controlTypes: [] },
    { label: 'extra source', controlTypes: ['keyboard', 'touch'] },
    { label: 'unrecognized source', controlTypes: ['mouse'] },
    { label: 'wrong case', controlTypes: ['Keyboard'] },
    { label: 'null source', controlTypes: [null] },
    { label: 'undefined source', controlTypes: [undefined] },
    { label: 'numeric source', controlTypes: [1] },
    { label: 'object source', controlTypes: [{}] },
    { label: 'nested array', controlTypes: [['touch']] },
    { label: 'sparse array', controlTypes: Array(1) },
  ])('explicitly rejects $label without enqueueing input', ({ controlTypes }) => {
    const { room, host, matchId } = playing();
    const enqueue = vi.spyOn(room, 'enqueue');
    expect(() => host.connection.handle({
      type: 'input', matchId, actions: ['hardDrop'], controlTypes,
    })).not.toThrow();
    expect(host.last('error')?.code).toBe('badRequest');
    expect(enqueue).not.toHaveBeenCalled();
    expect(finishThroughPort(room).round.controlType).toBe('unknown');
  });

  it('validates metadata against raw actions before dropping unknown actions', () => {
    const { room, host, matchId } = playing();
    const enqueue = vi.spyOn(room, 'enqueue');
    for (const controlTypes of [['touch'], ['touch', 'invalid']]) {
      host.connection.handle({
        type: 'input', matchId, actions: ['hardDrop', 'notAnAction'], controlTypes,
      });
      expect(host.last('error')?.code).toBe('badRequest');
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects unknown action enum values and preserves valid action/source order', () => {
    const { room, host, matchId } = playing();
    const enqueue = vi.spyOn(room, 'enqueue');
    host.connection.handle({
      type: 'input', matchId,
      actions: ['notAnAction', 'moveLeft', 42, 'hardDrop', null, 'rotateCw'],
      controlTypes: ['touch', 'keyboard', 'touch', 'unknown', 'touch', 'gamepad'],
    });
    expect(host.last('error')?.code).toBe('badRequest');
    expect(enqueue).not.toHaveBeenCalled();
    host.connection.handle({
      type: 'input', matchId, actions: ['moveLeft', 'hardDrop', 'rotateCw'],
      controlTypes: ['keyboard', 'unknown', 'gamepad'],
    });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      host.member().id, ['moveLeft', 'hardDrop', 'rotateCw'], matchId, ['keyboard', 'unknown', 'gamepad'],
    );
    expect(finishThroughPort(room).round.controlType).toBe('gamepad');
  });

  it('keeps the same budget for schema-valid actions and rejects over-budget attribution', () => {
    const { room, host, matchId, advance } = playing();
    host.connection.handle({
      type: 'input', matchId, actions: Array(240).fill('moveLeft'), controlTypes: [],
    });
    expect(host.last('error')?.code).toBe('badRequest');
    const enqueue = vi.spyOn(room, 'enqueue');
    host.connection.handle({
      type: 'input', matchId,
      actions: Array(240).fill('moveDown'),
      controlTypes: Array(240).fill('touch'),
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[1]).toHaveLength(240);
    host.send({ type: 'input', matchId, actions: ['moveLeft'], controlTypes: ['keyboard'] });
    expect(host.last('error')?.code).toBe('tooManyRequests');
    expect(enqueue).toHaveBeenCalledTimes(1);
    advance(1000);
    host.send({ type: 'input', matchId, actions: ['moveRight'], controlTypes: ['gamepad'] });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(finishThroughPort(room).round.controlType).toBe('touch');
  });

  it('accepts omitted metadata as unknown control usage', () => {
    const { room, host, matchId } = playing();
    host.send({ type: 'input', matchId, actions: ['hardDrop'] });
    expect(host.last('error')).toBeUndefined();
    expect(finishThroughPort(room).round.controlType).toBe('unknown');
  });
});

describe('input rate limiting', () => {
  /** Starts a room and records every action that actually reaches the match. */
  function playing() {
    const h = harness();
    const room = h.registry.create();
    const accepted: InputAction[] = [];
    const enqueue = room.enqueue.bind(room);
    room.enqueue = (playerId, actions, matchId) => {
      accepted.push(...actions);
      return enqueue(playerId, actions, matchId);
    };

    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    return { h, room, alice, accepted };
  }

  const steps = (count: number): InputAction[] => Array.from({ length: count }, () => 'moveDown');

  it('accepts a hard drag down, which costs one action per cell', () => {
    const { room, alice, accepted } = playing();

    // A full-height descent plus steering, repeated as fast as a hand can move.
    for (let burst = 0; burst < 4; burst++) alice.send({ type: 'input', matchId: room.roundId!, actions: steps(20) });

    expect(accepted).toHaveLength(80);
    room.dispose();
  });

  it('drops a burst that no hand could produce', () => {
    const { room, alice, accepted } = playing();

    alice.send({ type: 'input', matchId: room.roundId!, actions: steps(400) });

    expect(accepted).toHaveLength(0);
    room.dispose();
  });

  it('refills the budget every second', () => {
    const { h, room, alice, accepted } = playing();

    alice.send({ type: 'input', matchId: room.roundId!, actions: steps(240) });
    alice.send({ type: 'input', matchId: room.roundId!, actions: steps(1) });
    expect(accepted).toHaveLength(240);

    h.advance(1000);
    alice.send({ type: 'input', matchId: room.roundId!, actions: steps(1) });
    expect(accepted).toHaveLength(241);

    room.dispose();
  });
});

/**
 * Anything at all can arrive on a socket. A throw here escapes into the websocket message
 * handler and takes the process down, ending every match on the shard, so the only
 * acceptable answer to a malformed message is to ignore it.
 */
describe('messages that are not what they claim to be', () => {
  const rubbish: unknown[] = [
    { type: 'join', code: 1234, nickname: 'Anon-10005' },
    { type: 'join', code: {}, nickname: 'Anon-10005' },
    { type: 'join', code: 'ABCDEF', nickname: 42 },
    { type: 'join', code: 'ABCDEF', nickname: 'Anon-10005', resumeToken: 7 },
    { type: 'input', actions: {} },
    { type: 'input', actions: 'moveLeft' },
    { type: 'input', actions: 5 },
    { type: 'input', actions: [{}, null] },
    { type: 'ready', ready: 'yes' },
    { type: 'spectate', playerId: 7, spectator: 'no' },
    { type: 'configure', settings: null },
    { type: 'configure', settings: { matchMode: 'nonsense', gameMode: 9 } },
    { type: 'pong', id: 'one' },
    { type: 'nonsense' },
    null,
    'hello',
  ];

  it('ignores every one of them rather than throwing', () => {
    for (const message of rubbish) {
      const h = harness();
      const room = h.registry.create();

      const stranger = h.open();
      expect(() => stranger.send(message as ClientMessage), JSON.stringify(message)).not.toThrow();

      // Again from a seat, since some are only reachable once joined.
      const seated = h.open();
      seated.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
      expect(() => seated.send(message as ClientMessage), JSON.stringify(message)).not.toThrow();

      room.dispose();
    }
  });

  it('rejects unknown message types and enum values with the established badRequest response', () => {
    const h = harness();
    const room = h.registry.create();
    const host = h.open();
    host.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004' });

    host.connection.handle({ type: 'futureMessage', payload: true });
    expect(host.last('error')).toEqual({ type: 'error', code: 'badRequest', message: 'Unrecognised message.' });
    host.connection.handle({ type: 'addBot', difficulty: 'expert', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('badRequest');
    host.connection.handle({ type: 'lobbyFeedback', preset: 'custom', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('badRequest');
    host.connection.handle({
      type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'versus', gameMode: 'unknown', extended: false, powers: false },
    });
    expect(host.last('error')?.code).toBe('badRequest');
    expect(room.state().gameMode).toBe('marathon');
    room.dispose();
  });

  it('rejects hostile message shapes and oversized action bursts without throwing', () => {
    const h = harness();
    const room = h.registry.create();
    const host = h.open();
    host.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004' });
    const guest = h.open();
    guest.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008' });
    const hostile: unknown[] = [
      [], null,
      { type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: { deeply: { invalid: [] } }, nickname: [] },
      { type: 'input', matchId: 'round', actions: [[[{ invalid: true }]]] },
      { type: 'configure', lobbyRevision: [], settings: { matchMode: [], gameMode: {}, extended: null, powers: 'false' } },
    ];
    for (const message of hostile) {
      expect(() => host.connection.handle(message)).not.toThrow();
      expect(host.last('error')?.code).toBe('badRequest');
    }

    readyPlayers(room);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    const oversized = { type: 'input', matchId: room.roundId!, actions: Array(10_000).fill('moveLeft') };
    expect(() => host.connection.handle(oversized)).not.toThrow();
    expect(host.last('error')?.code).toBe('tooManyRequests');
    room.dispose();
  });

  it('never lets a made up game mode reach the match', () => {
    const h = harness();
    const room = h.registry.create();
    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });

    alice.send({
      type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'versus', gameMode: 'nonsense', extended: false, powers: false },
    } as unknown as ClientMessage);

    readyPlayers(room);
    expect(() => alice.send({ type: 'start', lobbyRevision: room.lobbyRevision })).not.toThrow();
    room.dispose();
  });

  it('rejects unknown action enum values before they reach the match', () => {
    const h = harness();
    const room = h.registry.create();
    const accepted: unknown[] = [];
    const enqueue = room.enqueue.bind(room);
    room.enqueue = (playerId, actions, matchId) => {
      accepted.push(...actions);
      return enqueue(playerId, actions, matchId);
    };

    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    alice.send({
      type: 'input', matchId: room.roundId!,
      actions: ['moveLeft', 'notAnAction', 42, null, 'hardDrop'],
    } as unknown as ClientMessage);

    expect(accepted).toEqual([]);
    expect(alice.last('error')?.code).toBe('badRequest');
    room.dispose();
  });

  it('keeps the rate limit working after a malformed burst', () => {
    const h = harness();
    const room = h.registry.create();
    const accepted: unknown[] = [];
    const enqueue = room.enqueue.bind(room);
    room.enqueue = (playerId, actions, matchId) => {
      accepted.push(...actions);
      return enqueue(playerId, actions, matchId);
    };

    const alice = h.open();
    alice.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10005' });
    const bob = h.open();
    bob.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10006' });
    readyPlayers(room);
    alice.send({ type: 'start', lobbyRevision: room.lobbyRevision });

    // A budget spent on something with no length leaves it NaN, and NaN admits everything.
    alice.send({ type: 'input', matchId: room.roundId!, actions: {} } as unknown as ClientMessage);
    alice.send({
      type: 'input', matchId: room.roundId!,
      actions: Array.from({ length: 400 }, () => 'moveDown'),
    } as unknown as ClientMessage);

    expect(accepted).toHaveLength(0);
    room.dispose();
  });
});
