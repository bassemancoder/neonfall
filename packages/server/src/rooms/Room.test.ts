import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MatchHost } from '@neonfall/core/host';
import {
  canStartRoomRound, LOBBY_FEEDBACK_PRESETS, LOBBY_HOST_GRACE_MS, MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION, parseRoomLeaderboardEligibility,
  PLAYER_ABSENCE_MS, type ClientMessage, type RoomSettings, type ServerMessage,
} from '@neonfall/core/net';
import { BroadcastPort, startMatch } from '../net/startMatch';
import { Connection } from '../net/Connection';
import { decodeServerFrame } from '../net/transport';
import { createDowngradeServerMessage } from '../net/downgrade';
import { ROOM_IDLE_MS, RoomRegistry, type RoomRegistryCheckpoint } from './RoomRegistry';
import { parseRoomSettings, roomMinimumProtocol, Room } from './Room';
import { googleOwnerId } from '../auth/session';
import { beginRound, finishThroughPort, manualClock, readyPlayers, roomHarness } from './testHelpers';
import { BLOCK_GEOMETRY_PROTOCOL, isRoomPlayerLimit, roomPlayerCapacity } from '@neonfall/core/net/protocol';

const settings: RoomSettings = {
  matchMode: 'coop', gameMode: 'marathon', extended: true, powers: false,
};

const teamSettings: RoomSettings = {
  matchMode: 'teamWar', gameMode: 'marathon', extended: false, powers: false,
  teamOrder: [0, 2, 1, 3],
};

describe('mixed-version room broadcasts', () => {
  it('encodes once per distinct member version and delivers each adapted shape', () => {
    const previousVersion = NETWORK_PROTOCOL_VERSION;
    const currentVersion = NETWORK_PROTOCOL_VERSION + 1;
    const registry = new Map<number, (message: ServerMessage) => ServerMessage>([[previousVersion, (message) => {
      if (message.type !== 'joined') return message;
      return { ...message, room: { ...message.room, name: 'Adapted room' } };
    }]]);
    const room = new Room({
      code: 'AZZZZZ', randomInt: () => 1, token: () => 'token', now: () => 1,
      networkProtocolVersion: currentVersion, minNetworkProtocolVersion: previousVersion,
      downgradeServerMessage: createDowngradeServerMessage(currentVersion, registry),
    });
    const delivered = new Map<number, Array<{ message: ServerMessage; encoded: Buffer | undefined }>>();
    const versions = [previousVersion, currentVersion, previousVersion, currentVersion, previousVersion];
    for (const [index, version] of versions.entries()) {
      const messages: Array<{ message: ServerMessage; encoded: Buffer | undefined }> = [];
      delivered.set(index, messages);
      room.join(`Player ${index}`, (message, encoded) => messages.push({ message, encoded }), false, {
        protocolVersion: version,
      });
    }
    const message: ServerMessage = {
      type: 'joined', protocolVersion: currentVersion, serverProtocolVersion: currentVersion,
      minProtocolVersion: previousVersion,
      playerId: 'p1', resumeToken: 'token', resumeGeneration: 0, room: room.state(),
    };

    const stringify = vi.spyOn(JSON, 'stringify');
    room.broadcast(message);
    const encodingCount = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(encodingCount).toBe(2);
    for (const [index, version] of versions.entries()) {
      const delivery = delivered.get(index)?.[0];
      expect(decodeServerFrame(delivery!.encoded!)).toEqual(JSON.parse(JSON.stringify(delivery?.message)));
      if (version === previousVersion) {
        expect(delivery?.message).toMatchObject({ serverProtocolVersion: currentVersion, minProtocolVersion: previousVersion,
          room: { name: 'Adapted room' } });
      } else {
        expect(delivery?.message).toMatchObject({ serverProtocolVersion: currentVersion, minProtocolVersion: previousVersion });
      }
    }
  });

  it('updates a retained member to the refreshed protocol on resume', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const member = guest.member();
    readyPlayers(room);
    beginRound(room);
    guest.connection.close();

    expect(room.resume(member, () => {}, false, NETWORK_PROTOCOL_VERSION)).toBe(true);
    expect(member.protocolVersion).toBe(NETWORK_PROTOCOL_VERSION);
    host.connection.close();
    room.dispose();
  });
});

describe('room settings parsing', () => {
  it('defaults legacy settings to planar and gates projected rooms to protocol 32', () => {
    expect(parseRoomSettings(settings)).toEqual(settings);
    expect(parseRoomSettings({ ...settings, blockGeometry: 'projected3d' })).toEqual({
      ...settings, blockGeometry: 'projected3d',
    });
    expect(parseRoomSettings({ ...settings, blockGeometry: 'volume' })).toBeNull();
    expect(parseRoomSettings({ ...settings, blockGeometry: 'projected3d', tactics: { length: 'quick' } }))
      .toMatchObject({ blockGeometry: 'projected3d', tactics: { length: 'quick' } });
    expect(roomMinimumProtocol(settings)).toBe(MIN_NETWORK_PROTOCOL_VERSION);
    expect(roomMinimumProtocol({ ...settings, blockGeometry: 'projected3d' })).toBe(Math.max(BLOCK_GEOMETRY_PROTOCOL, MIN_NETWORK_PROTOCOL_VERSION));
    expect(roomMinimumProtocol({ ...settings, blockGeometry: 'projected3d' })).toBeLessThanOrEqual(NETWORK_PROTOCOL_VERSION);
  });

  it('preserves geometry through readiness, discovery and canonical round config', () => {
    const { room, open } = roomHarness('public');
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    readyPlayers(room);
    expect(room.configure(host.member().id, { ...settings, blockGeometry: 'projected3d' }, room.lobbyRevision)).toBe(true);
    expect(room.state().players.filter((player) => !player.bot).every((player) => !player.ready)).toBe(true);
    expect(room.publicSummary()).toMatchObject({ blockGeometry: 'projected3d' });
    expect(room.addBot(host.member().id, { difficulty: 'easy' }, room.lobbyRevision)).toBe(true);
    readyPlayers(room);
    beginRound(room);
    expect(room.matchConfig).toMatchObject({
      blockGeometry: 'projected3d',
      boards: expect.arrayContaining([
        expect.objectContaining({ players: expect.arrayContaining([expect.objectContaining({ bot: { difficulty: 'easy' } })]) }),
      ]),
    });
    expect(guest.last('started')?.config).toMatchObject({ blockGeometry: 'projected3d' });
  });

  it('accepts projected geometry with every admitted protocol, since the cutover is newer than projected rooms', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Oldest', vi.fn(), false, { protocolVersion: MIN_NETWORK_PROTOCOL_VERSION });
    expect(room.configure(host.member().id, { ...settings, blockGeometry: 'projected3d' }, room.lobbyRevision)).toBe(true);
  });

  it('strips unknown keys while rejecting known server-owned settings', () => {
    expect(parseRoomSettings({ ...settings, futureRule: { enabled: true } })).toEqual(settings);
    expect(parseRoomSettings({ ...settings, visibility: 'public' })).toBeNull();

    expect(parseRoomSettings({
      ...settings,
      futureRoomField: true,
      tactics: { length: 'quick', futureTacticsField: true },
    })).toEqual({
      matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false,
      tactics: { length: 'quick' },
    });
    expect(parseRoomSettings({
      ...settings,
      tactics: { length: 'quick', seed: 4 },
    })).toBeNull();
  });

  it('keeps the Tactics Advanced choice and rejects a malformed one', () => {
    expect(parseRoomSettings({ ...settings, tactics: { length: 'long', advanced: true } })?.tactics)
      .toEqual({ length: 'long', advanced: true });
    expect(parseRoomSettings({ ...settings, tactics: { length: 'long', advanced: false } })?.tactics)
      .toEqual({ length: 'long' });
    expect(parseRoomSettings({ ...settings, tactics: { length: 'long', advanced: 'yes' } })).toBeNull();
  });
});

describe('configurable room capacity', () => {
  it.each([2, 3, 4, 5, 6])('enforces a %i-seat limit for humans, CPUs and Watch-to-Play', (playerLimit) => {
    const { room, open, connect } = roomHarness('public');
    const host = open('Anon-10004');
    expect(room.state().maxPlayers).toBe(6);
    host.send({ type: 'configure', settings: { ...settings, playerLimit }, lobbyRevision: room.lobbyRevision });
    expect(host.last('room')?.room).toMatchObject({ playerLimit, maxPlayers: playerLimit });
    expect(roomPlayerCapacity({ ...settings, playerLimit })).toBe(playerLimit);
    for (let count = 1; count < playerLimit; count++) {
      expect(room.addBot(host.member().id, { difficulty: 'easy' }, room.lobbyRevision)).toBe(true);
    }
    expect(room.isFull).toBe(true);
    expect(room.publicSummary()).toMatchObject({ playerCount: playerLimit, maxPlayers: playerLimit });
    const extra = connect();
    extra.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10025', role: 'player' });
    expect(extra.last('error')?.code).toBe('roomFull');
    const watcher = open('Anon-10022');
    expect(watcher.member().spectator).toBe(true);
    expect(room.addBot(host.member().id, { difficulty: 'easy' }, room.lobbyRevision)).toBe(false);
    expect(room.setSpectator(watcher.member().id, watcher.member().id, false, room.lobbyRevision)).toBe(false);
    readyPlayers(room);
    expect(canStartRoomRound(room.state())).toBe(true);
  });

  it.each([0, 1, 7, -1, 2.5, '2', null, NaN])('rejects invalid limits in ordinary and Tactics settings: %s', (playerLimit) => {
    expect(isRoomPlayerLimit(playerLimit)).toBe(false);
    expect(parseRoomSettings({ ...settings, playerLimit })).toBeNull();
    expect(parseRoomSettings({ ...settings, playerLimit, tactics: { length: 'quick' } })).toBeNull();
  });

  it('allows only current host lobby edits, preserving state on refusal and no-op edits', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    room.addBot(host.member().id, { difficulty: 'easy' }, room.lobbyRevision);
    const chosen = { ...settings, playerLimit: 4 };
    expect(room.configure(host.member().id, chosen, room.lobbyRevision)).toBe(true);
    readyPlayers(room);
    const before = room.state();
    expect(room.configure(guest.member().id, { ...chosen, playerLimit: 3 }, room.lobbyRevision)).toBe(false);
    expect(room.configure(host.member().id, { ...chosen, playerLimit: 3 }, room.lobbyRevision - 1)).toBe(false);
    expect(room.configure(host.member().id, { ...chosen, playerLimit: 2 }, room.lobbyRevision)).toBe(false);
    expect(room.state()).toEqual(before);
    expect(room.configure(host.member().id, chosen, room.lobbyRevision)).toBe(true);
    expect(room.state()).toEqual(before);
    expect(room.configure(host.member().id, { ...chosen, playerLimit: 3 }, room.lobbyRevision)).toBe(true);
    expect(room.lobbyRevision).toBeGreaterThan(before.lobbyRevision);
    expect(room.state().players.filter((player) => !player.bot).every((player) => !player.ready)).toBe(true);
    beginRound(room);
    expect(room.configure(host.member().id, chosen, room.lobbyRevision)).toBe(false);
    finishThroughPort(room);
    expect(room.configure(host.member().id, chosen, room.lobbyRevision)).toBe(false);
    host.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(room.state()).toMatchObject({ playerLimit: 3, maxPlayers: 3 });
    beginRound(room);
    expect(room.matchConfig!.boards[0].players).toHaveLength(3);
    expect(room.matchConfig).not.toHaveProperty('playerLimit');
  });

  it.each([false, true])('requires current-protocol retained members, including watchers: %s', (spectator) => {
    const { room, open, connect } = roomHarness();
    const host = open('Anon-10004');
    const legacyVersion = MIN_NETWORK_PROTOCOL_VERSION - 1;
    const older = room.join('Anon-10026', vi.fn(), spectator);
    older.protocolVersion = legacyVersion;
    const before = room.state();
    expect(room.configure(host.member().id, { ...settings, playerLimit: 2 }, room.lobbyRevision)).toBe(false);
    expect(room.state()).toEqual(before);
    room.remove(older.id);
    expect(room.configure(host.member().id, { ...settings, playerLimit: 2 }, room.lobbyRevision)).toBe(true);
    const rejected = connect();
    rejected.send({ type: 'join', protocolVersion: legacyVersion, code: room.code, nickname: 'Anon-10026', role: spectator ? 'spectator' : 'player' });
    expect(rejected.last('error')?.code).toBe('versionMismatch');
    expect(rejected.last('joined')).toBeUndefined();
    expect(() => room.join('Anon-10026', vi.fn(), spectator, { protocolVersion: legacyVersion })).toThrow();
    expect(room.configure(host.member().id, { ...settings, playerLimit: 6 }, room.lobbyRevision)).toBe(true);
    const stillRejected = connect();
    stillRejected.send({ type: 'join', protocolVersion: legacyVersion, code: room.code, nickname: 'Anon-10026', role: spectator ? 'spectator' : 'player' });
    expect(stillRejected.last('error')?.code).toBe('versionMismatch');
    expect(stillRejected.last('joined')).toBeUndefined();
    const accepted = connect();
    accepted.send({ type: 'join', protocolVersion: MIN_NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10026', role: spectator ? 'spectator' : 'player' });
    expect(accepted.last('joined')?.protocolVersion).toBe(MIN_NETWORK_PROTOCOL_VERSION);
  });

  it('preserves chosen capacity across omitted settings and fixed-four Team War', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const configure = (next: RoomSettings) => room.configure(host.member().id, next, room.lobbyRevision);
    expect(configure({ ...settings, playerLimit: 3 })).toBe(true);
    expect(configure(teamSettings)).toBe(false);
    expect(room.state()).toMatchObject({ playerLimit: 3, maxPlayers: 3 });
    expect(configure({ ...settings, playerLimit: 5 })).toBe(true);
    expect(configure(teamSettings)).toBe(true);
    expect(room.state()).toMatchObject({ playerLimit: 5, maxPlayers: 4 });
    expect(configure(settings)).toBe(true);
    expect(room.state()).toMatchObject({ playerLimit: 5, maxPlayers: 5 });
    expect(configure({ ...settings, tactics: { length: 'quick' } })).toBe(true);
    expect(room.state()).toMatchObject({ playerLimit: 5, maxPlayers: 5, tactics: { length: 'quick' } });
    expect(configure({ ...settings, gameMode: 'chill', chillLevel: 7 })).toBe(true);
    expect(room.state()).toMatchObject({ playerLimit: 5, maxPlayers: 5, gameMode: 'chill', chillLevel: 7 });
  });

  it('switches Tactics Advanced, clearing readiness and publishing it', () => {
    const { room, open } = roomHarness('public');
    const host = open('Anon-10004');
    const guest = open('Anon-10026');
    const configure = (next: RoomSettings) => room.configure(host.member().id, next, room.lobbyRevision);
    expect(configure({ ...settings, tactics: { length: 'quick' } })).toBe(true);
    guest.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    expect(guest.member().ready).toBe(true);
    const revision = room.lobbyRevision;
    expect(room.configure(guest.member().id, { ...settings, tactics: { length: 'quick', advanced: true } }, revision)).toBe(false);
    expect(configure({ ...settings, tactics: { length: 'quick', advanced: true } })).toBe(true);
    expect(guest.member().ready).toBe(false);
    expect(room.state().tactics).toEqual({ length: 'quick', advanced: true });
    expect(room.publicSummary()?.tactics).toEqual({ length: 'quick', advanced: true });
    expect(configure({ ...settings, tactics: { length: 'quick' } })).toBe(true);
    expect(room.state().tactics).toEqual({ length: 'quick' });
  });
});

describe('six-player room capacity', () => {
  it('admits p6, refuses a seventh explicit player and keeps code-join watcher fallback', () => {
    const { room, open, connect } = roomHarness('public');
    const host = open('Anon-10004');
    for (let seat = 2; seat <= 5; seat++) host.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    const sixth = open('Anon-10027');
    expect(sixth.member().id).toBe('p6');
    expect(sixth.member().spectator).toBe(false);
    expect(room.isFull).toBe(true);
    expect(room.publicSummary()).toMatchObject({ playerCount: 6, maxPlayers: 6 });
    const extra = connect();
    extra.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10025', role: 'player' });
    expect(extra.last('error')?.code).toBe('roomFull');
    const watcher = open('Anon-10022');
    expect(watcher.member().spectator).toBe(true);
    expect(room.addBot(host.member().id, { difficulty: 'easy' }, room.lobbyRevision)).toBe(false);
    expect(room.setSpectator(watcher.member().id, watcher.member().id, false, room.lobbyRevision)).toBe(false);
    readyPlayers(room);
    expect(canStartRoomRound(room.state())).toBe(true);
    const before = room.state();
    expect(room.configure(host.member().id, teamSettings, room.lobbyRevision)).toBe(false);
    expect(room.state()).toEqual(before);
    const token = sixth.member().resumeToken;
    const clock = beginRound(room);
    sixth.send({ type: 'input', matchId: room.roundId!, actions: ['hardDrop'] });
    clock.tick(3);
    expect(room.matchSnapshot!.boards[5].pilots[0].stats.piecesPlaced).toBe(1);
    sixth.connection.close();
    const resumed = open('Anon-10027', token);
    expect(resumed.member().id).toBe('p6');
    finishThroughPort(room);
    host.send({ type: 'returnToLobby', matchId: room.roundId! });
    beginRound(room);
    expect(resumed.member().id).toBe('p6');
    expect(room.matchConfig!.boards).toHaveLength(6);
  });

  it('validates recipient IDs against the shared limit without accepting noncanonical seats', () => {
    for (const recipientId of ['p1', 'p5', 'p6', 's1', 's100']) {
      const value = { state: 'eligible', scope: 'versus', recipientId };
      expect(parseRoomLeaderboardEligibility(value)).toEqual(value);
    }
    for (const recipientId of ['p0', 'p7', 'p06', 'p6.0', 'p6extra', 's0']) {
      expect(parseRoomLeaderboardEligibility({ state: 'eligible', scope: 'versus', recipientId })).toBeUndefined();
    }
  });

  it('compacts sparse membership IDs for Team War without losing identity or socket authority', () => {
    const { room, open } = roomHarness('public');
    const host = open('Anon-10004');
    const second = open('Anon-10028');
    open('Anon-10029');
    open('Anon-10030');
    const fifth = open('Anon-10031');
    const member = fifth.member();
    const token = member.resumeToken;
    second.connection.close();
    expect(room.configure(host.member().id, teamSettings, room.lobbyRevision)).toBe(true);
    expect(member.id).toBe('p4');
    expect(member.resumeToken).toBe(token);
    expect(room.memberByToken(token)).toBe(member);
    expect(fifth.last('joined')?.playerId).toBe('p4');
    expect(room.state()).toMatchObject({ maxPlayers: 4 });
    expect(room.publicSummary()).toMatchObject({ maxPlayers: 4, playerCount: 4 });
    expect(room.isFull).toBe(true);
    fifth.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    expect(member.ready).toBe(true);
    readyPlayers(room);
    const config = room.buildConfig();
    expect(config.boards.flatMap((board) => board.players).find((player) => player.name === 'Anon-10031')?.seat).toBe(3);
    expect(room.configure(host.member().id, settings, room.lobbyRevision)).toBe(true);
    expect(room.isFull).toBe(false);
    expect(open('Anon-10032').member().id).toBe('p5');
  });
});

describe('lobby host departure', () => {
  const closed = { type: 'error', code: 'roomNotFound', message: 'The host left the lobby. This room is closed.' } as const;

  describe.each(['private', 'public'] as const)('%s rooms', (visibility) => {
    it.each(['leave', 'remove', 'rematch'] as const)('closes on %s without promoting any remaining member', (departure) => {
      const { room, registry, open, connect } = roomHarness(visibility);
      const host = open('Anon-10004');
      const guest = open('Anon-10008');
      const watcher = open('Anon-10022');
      watcher.send({ type: 'spectate', playerId: watcher.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
      host.send({ type: 'addBot', difficulty: 'normal', lobbyRevision: room.lobbyRevision });
      let previousRound = 'old-round';
      if (departure === 'rematch') {
        beginRound(room);
        finishThroughPort(room);
        previousRound = room.roundId!;
        host.send({ type: 'returnToLobby', matchId: previousRound });
      }
      const members = [host.member(), guest.member(), watcher.member()];
      const before = [guest.received.length, watcher.received.length];
      if (departure === 'remove') room.remove(members[0]!.id);
      else host.send({ type: 'leave' });

      expect(registry.get(room.code)).toBeUndefined();
      expect(registry.size).toBe(0);
      expect(registry.publicRooms()).toEqual([]);
      expect(room.publicSummary()).toBeNull();
      expect(room.state().players).toEqual([]);
      expect(room.roundId).toBeNull();
      for (const [index, client] of [guest, watcher].entries()) {
        expect(client.received.slice(before[index])).toEqual([closed]);
        expect(client.connection.joined).toBe(false);
      }
      for (const member of members) {
        expect(member).toMatchObject({ connected: false, host: false, send: null });
        expect(room.resume(member, () => {})).toBe(false);
        expect(room.memberByToken(member.resumeToken)).toBeUndefined();
        for (const role of ['player', 'spectator'] as const) {
          for (const recovery of [{}, { resumeToken: member.resumeToken },
            { resumeToken: member.resumeToken, resumeMatchId: previousRound, resumeGeneration: 0, rejoin: true }]) {
            const retry = connect();
            retry.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
              nickname: member.name, role, ...recovery });
            expect(retry.last('error')?.code).toBe('roomNotFound');
            expect(retry.last('joined')).toBeUndefined();
          }
        }
      }
      host.connection.close();
      guest.connection.close();
      watcher.connection.close();
      room.remove(members[0]!.id);
      expect(registry.sweep()).toBe(0);
      expect(guest.received.slice(before[0])).toEqual([closed]);
      expect(watcher.received.slice(before[1])).toEqual([closed]);
    });
  });

  it('closes a Team War lobby when its disconnected spectator host never returns, even with four CPUs and another watcher', () => {
    const { room, registry, open, advance } = roomHarness();
    const host = open('Anon-10004');
    room.configure(host.member().id, teamSettings, room.lobbyRevision);
    host.send({ type: 'spectate', playerId: host.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    for (let index = 0; index < 4; index++) {
      host.send({ type: 'addBot', difficulty: 'normal', lobbyRevision: room.lobbyRevision });
    }
    const watcher = open('Anon-10022');
    expect(host.member()).toMatchObject({ host: true, spectator: true });
    expect(watcher.member().spectator).toBe(true);
    host.connection.close();
    expect(registry.get(room.code)).toBe(room);
    advance(LOBBY_HOST_GRACE_MS);
    room.checkDeadlines();
    expect(registry.get(room.code)).toBeUndefined();
    expect(watcher.last('error')).toEqual(closed);
    expect(room.state().players).toEqual([]);
  });

  it('revokes the room before notification callbacks can reenter departure, admission or lobby commands', () => {
    const { room, registry, open, connect } = roomHarness();
    const host = open('Anon-10004');
    const hostMember = host.member();
    const notice = vi.fn(() => {
      expect(registry.get(room.code)).toBeUndefined();
      expect(room.resume(hostMember, () => {})).toBe(false);
      expect(room.canStart(hostMember.id, room.lobbyRevision)).toBe(false);
      expect(room.configure(hostMember.id, settings, room.lobbyRevision)).toBe(false);
      expect(() => room.join('Intruder', () => {})).toThrow('That room cannot accept this membership.');
      guest.connection.close();
      last.connection.close();
      room.disconnect(hostMember.id);
      room.remove(hostMember.id);
    });
    const guest = connect((message) => { if (message.type === 'error') notice(); });
    guest.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008' });
    const last = open('Anon-10033');
    host.send({ type: 'leave' });
    expect(notice).toHaveBeenCalledOnce();
    expect(last.last('error')).toEqual(closed);
    expect(last.received.filter((message) => message.type === 'error')).toHaveLength(1);
  });
});

describe('lobby host connection loss', () => {
  const closed = { type: 'error', code: 'roomNotFound', message: 'The host left the lobby. This room is closed.' } as const;

  it.each(['private', 'public'] as const)('holds a %s lobby for the host and lets them reclaim it', (visibility) => {
    const { room, registry, open, advance } = roomHarness(visibility);
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const owner = host.member();
    guest.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    host.connection.close();

    expect(registry.get(room.code)).toBe(room);
    expect(owner).toMatchObject({ host: true, connected: false });
    expect(guest.last('room')?.room.players.find((player) => player.id === owner.id)).toMatchObject({ host: true, connected: false });
    expect(guest.member()).toMatchObject({ host: false, ready: false });
    expect(room.configure(guest.member().id, settings, room.lobbyRevision)).toBe(false);
    guest.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(guest.last('error')?.code).toBe('notHost');
    const late = open('Anon-10016');
    expect(late.member().host).toBe(false);
    expect(owner.host).toBe(true);

    advance(LOBBY_HOST_GRACE_MS - 1);
    room.checkDeadlines();
    const returned = open('Anon-10004', owner.resumeToken);
    expect(returned.member()).toBe(owner);
    expect(owner).toMatchObject({ host: true, connected: true });
    expect(guest.member().host).toBe(false);
    expect(guest.received).not.toContainEqual(closed);
    advance(LOBBY_HOST_GRACE_MS);
    room.checkDeadlines();
    expect(registry.get(room.code)).toBe(room);
    expect(room.configure(owner.id, settings, room.lobbyRevision)).toBe(true);
  });

  it('closes the lobby when the host does not return within the grace period', () => {
    const { room, registry, open, connect, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const token = host.member().resumeToken;
    host.connection.close();
    advance(LOBBY_HOST_GRACE_MS - 1);
    room.checkDeadlines();
    expect(registry.get(room.code)).toBe(room);
    advance(1);
    room.checkDeadlines();
    expect(registry.get(room.code)).toBeUndefined();
    expect(guest.last('error')).toEqual(closed);
    const retry = connect();
    retry.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004', resumeToken: token });
    expect(retry.last('error')?.code).toBe('roomNotFound');
  });

  it('keeps a lone host\'s new lobby open until the grace period ends', () => {
    const { room, registry, open, advance } = roomHarness();
    const host = open('Anon-10004');
    const owner = host.member();
    host.connection.close();
    advance(LOBBY_HOST_GRACE_MS - 1);
    expect(registry.sweep()).toBe(0);
    room.checkDeadlines();
    expect(open('Anon-10004', owner.resumeToken).member()).toBe(owner);
    expect(owner.host).toBe(true);
  });

  it('does not hold the lobby for a disconnected non-host', () => {
    const { room, open } = roomHarness();
    open('Anon-10004');
    const guest = open('Anon-10008');
    const member = guest.member();
    guest.connection.close();
    expect(room.memberByToken(member.resumeToken)).toBeUndefined();
  });
});

describe('returning round host', () => {
  it.each([
    { phase: 'playing', departure: 'disconnect' },
    { phase: 'playing', departure: 'leave' },
    { phase: 'results', departure: 'disconnect' },
    { phase: 'results', departure: 'leave' },
  ] as const)('reclaims host after a $departure during $phase', ({ phase, departure }) => {
    const { room, open, connect } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const owner = host.member();
    beginRound(room);
    const matchId = room.roundId!;
    if (phase === 'results') finishThroughPort(room);
    if (departure === 'leave') host.send({ type: 'leave' });
    else host.connection.close();
    expect(guest.member().host).toBe(true);

    const returned = connect();
    returned.send({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004',
      resumeToken: owner.resumeToken,
      ...(departure === 'leave' ? { resumeMatchId: matchId, resumeGeneration: 0, rejoin: true } : {}),
    });
    expect(returned.member()).toBe(owner);
    expect(owner.host).toBe(true);
    expect(guest.member().host).toBe(false);
    expect(guest.last('room')?.room.players.find((player) => player.id === owner.id)?.host).toBe(true);

    // A returning non-host never takes the role from the round's host.
    const guestToken = guest.member().resumeToken;
    guest.connection.close();
    open('Anon-10008', guestToken);
    expect(owner.host).toBe(true);

    if (phase === 'playing') finishThroughPort(room);
    expect(room.returnToLobby(room.member('p2')!.id, matchId)).toBe(false);
    expect(room.returnToLobby(owner.id, matchId)).toBe(true);
    expect(owner.host).toBe(true);
  });

  it('keeps the stand-in as lobby host when the starter is still away at the lobby return', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const third = open('Anon-10029');
    const ownerToken = host.member().resumeToken;
    beginRound(room);
    host.connection.close();
    finishThroughPort(room);
    expect(room.returnToLobby(guest.member().id, room.roundId!)).toBe(true);
    expect(room.memberByToken(ownerToken)).toBeUndefined();
    expect(guest.member().host).toBe(true);

    // The next round belongs to whoever started it.
    beginRound(room);
    const guestToken = guest.member().resumeToken;
    guest.connection.close();
    expect(third.member().host).toBe(true);
    open('Anon-10008', guestToken);
    expect(guest.member().host).toBe(true);
    expect(third.member().host).toBe(false);
  });

  it('reclaims host in an online Tactics round', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const owner = host.member();
    host.send({ type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { ...settings, matchMode: 'versus', extended: false, tactics: { length: 'quick' } } });
    readyPlayers(room);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(room.phase).toBe('playing');
    host.connection.close();
    expect(guest.member().host).toBe(true);
    open('Anon-10004', owner.resumeToken);
    expect(owner.host).toBe(true);
    expect(guest.member().host).toBe(false);
  });

  it('remembers the Tactics starter even when seat compaction renumbers them', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const third = open('Anon-10029');
    beginRound(room);
    host.connection.close();
    finishThroughPort(room);
    expect(room.returnToLobby(guest.member().id, room.roundId!)).toBe(true);
    expect([guest.member().id, third.member().id]).toEqual(['p2', 'p3']);

    guest.send({ type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { ...settings, matchMode: 'versus', extended: false, tactics: { length: 'quick' } } });
    readyPlayers(room);
    guest.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(room.phase).toBe('playing');
    // The former p3 now holds the starter's old ID, p2.
    expect([guest.member().id, third.member().id]).toEqual(['p1', 'p2']);
    const guestToken = guest.member().resumeToken;
    guest.connection.close();
    expect(third.member().host).toBe(true);
    open('Anon-10008', guestToken);
    expect(guest.member().host).toBe(true);
    expect(third.member().host).toBe(false);
  });
});

describe('Architect room admission', () => {
  it.each([
    { matchMode: 'solo', extended: false, powers: false },
    { matchMode: 'coop', extended: false, powers: false },
    { matchMode: 'coop', extended: true, powers: false },
    { matchMode: 'versus', extended: false, powers: false },
    { matchMode: 'versusWar', extended: false, powers: false },
    { matchMode: 'versusWar', extended: false, powers: true },
    { matchMode: 'teamWar', extended: false, powers: false },
  ] as const)(
    'admits Architect $matchMode (wide=$extended, powers=$powers) through watch, recovery and rematch', (options) => {
      const { matchMode } = options;
      const { room, open } = roomHarness('public');
      const host = open('Anon-10004');
      const guest = open('Anon-10008');
      if (matchMode === 'solo') {
        guest.send({ type: 'spectate', playerId: guest.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
      }
      if (matchMode === 'teamWar') { open('Anon-10029'); open('Anon-10030'); }
      const architect: RoomSettings = { ...options, gameMode: 'architect',
        ...(matchMode === 'teamWar' ? { teamOrder: [2, 3, 0, 1] } : {}) };
      expect(parseRoomSettings(architect)).toEqual(architect);
      host.send({ type: 'configure', settings: architect, lobbyRevision: room.lobbyRevision });
      expect(host.last('error')).toBeUndefined();
      readyPlayers(room);
      const before = room.state();
      expect(canStartRoomRound(before)).toBe(true);
      expect(room.publicSummary()).toMatchObject({ ...options, gameMode: 'architect' });
      for (const field of ['chillLevel', 'dailyChallengeId', 'maxDurationTicks', 'architect', 'objectiveSeed']) {
        expect(parseRoomSettings({ ...architect, [field]: 1 })).toBeNull();
      }
      expect(parseRoomSettings({ ...architect, gameMode: 'unknown' })).toBeNull();
      const clock = beginRound(room);
      const config = room.matchConfig!;
      expect(config).toMatchObject({ gameMode: 'architect', matchMode });
      host.send({ type: 'input', matchId: room.roundId!, actions: ['hardDrop'] });
      clock.tick(3);
      const snapshot = room.matchSnapshot!;
      expect(snapshot.boards.every((board) => board.architect !== null)).toBe(true);
      const watcher = open('Anon-10022');
      expect(watcher.member().spectator).toBe(true);
      expect(watcher.last('started')?.config).toMatchObject({ gameMode: 'architect', seed: 0 });
      expect(watcher.last('snapshot')?.snapshot).toEqual(snapshot);
      const token = guest.member().resumeToken;
      guest.connection.close();
      const resumed = open('Anon-10008', token);
      expect(resumed.last('started')?.config).toMatchObject({ gameMode: 'architect', matchMode, seed: 0 });
      expect(resumed.last('snapshot')?.snapshot).toEqual(snapshot);
      expect(room.configure(host.member().id, { ...architect, gameMode: 'marathon' }, room.lobbyRevision)).toBe(false);
      finishThroughPort(room);
      host.send({ type: 'returnToLobby', matchId: room.roundId! });
      expect(room.phase).toBe('lobby');
      beginRound(room);
      expect(room.matchConfig).toMatchObject({ gameMode: 'architect', matchMode });
      expect(room.matchConfig?.matchId).not.toBe(config.matchId);
      expect(room.matchSnapshot?.boards.every((board) => board.architect?.completed === 0)).toBe(true);
      expect(room.publicSummary()?.gameMode).toBe('architect');
    },
  );

  it('gates the two-piece Tactics market at the current protocol before membership admission', () => {
    const { room, connect } = roomHarness();
    const client = connect();
    client.send({ type: 'join', protocolVersion: MIN_NETWORK_PROTOCOL_VERSION - 1, code: room.code, nickname: 'Old client' });
    expect(client.last('error')?.code).toBe('versionMismatch');
    expect(room.state().players).toHaveLength(0);
  });
});

describe('public room leaderboard eligibility', () => {
  const identity = { clientId: googleOwnerId('indicator-host'), accountSessionId: 'indicator-session-123', leaderboardName: 'AlexM' };

  it('previews canonical solo and wide co-op without consuming randomness or changing readiness', () => {
    const randomInt = vi.fn(() => 42);
    const room = new Room({ code: 'ABCDEF', randomInt, token: () => 'test-token', now: () => 1000 });
    const owner = room.join('Host', () => {}, false, identity);
    expect(room.state().leaderboardEligibility).toEqual({ state: 'eligible', scope: 'solo', recipientId: owner.id });
    room.join('Guest', () => {});
    expect(room.state().leaderboardEligibility).toEqual({ state: 'eligible', scope: 'versus', recipientId: owner.id });
    room.configure(owner.id, settings, room.lobbyRevision);
    readyPlayers(room);
    const before = room.state();
    expect(before.leaderboardEligibility).toEqual({ state: 'eligible', scope: 'coopWide', recipientId: owner.id });
    expect(room.state()).toEqual(before);
    expect(randomInt).not.toHaveBeenCalled();
    const publicState = JSON.stringify(before);
    for (const secret of [identity.clientId, identity.accountSessionId, 'leaderboardName', 'accountSessionId', 'clientId']) {
      expect(publicState).not.toContain(secret);
    }
    room.dispose();
  });

  it('previews a promoted host through sparse lobby seats and canonical round reassignment', () => {
    const randomInt = vi.fn(() => 42);
    let token = 0;
    const room = new Room({ code: 'ABCDEF', randomInt, token: () => `token-${token++}`, now: () => 1000 });
    try {
      const first = room.join('Anon-10042', () => {});
      const second = room.join('Anon-10028', () => {});
      const owner = room.join('Owner', () => {}, false, identity);
      beginRound(room);
      room.disconnect(first.id);
      room.disconnect(second.id);
      finishThroughPort(room);
      expect(room.returnToLobby(owner.id, room.roundId!)).toBe(true);
      randomInt.mockClear();
      room.join('Guest', () => {});
      expect(owner.id).toBe('p3');
      expect(room.state().leaderboardEligibility).toEqual({ state: 'eligible', scope: 'versus', recipientId: 'p3' });
      expect(randomInt).not.toHaveBeenCalled();
      readyPlayers(room);
      const config = room.buildConfig();
      const host = new MatchHost({ post: () => {} }, { running: false, start: () => {}, stop: () => {} });
      expect(room.start(owner.id, host, config, room.lobbyRevision)).toBe(true);
      expect(owner.id).not.toBe('p3');
      expect(room.runningMatch()).toMatchObject({ leaderboardEligibility: { state: 'eligible', scope: 'versus', recipientId: owner.id } });
    } finally {
      room.dispose();
    }
  });

  it('uses the host account rather than a teammate account and updates prospective host changes', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    Object.assign(guest.member(), identity);
    room.configure(host.member().id, settings, room.lobbyRevision);
    expect(room.state().leaderboardEligibility).toEqual({ state: 'unranked', reason: 'hostAccount' });
    beginRound(room);
    finishThroughPort(room);
    host.connection.close();
    expect(room.returnToLobby(guest.member().id, room.roundId!)).toBe(true);
    expect(room.state().leaderboardEligibility).toEqual({ state: 'eligible', scope: 'solo', recipientId: guest.member().id });
  });

  it('freezes the original recipient through host changes and retains substitution exclusion after return', () => {
    const { room, open, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const owner = host.member();
    Object.assign(owner, identity);
    room.configure(owner.id, settings, room.lobbyRevision);
    beginRound(room);
    const eligibility = { state: 'eligible', scope: 'coopWide', recipientId: owner.id };
    expect(host.last('started')?.leaderboardEligibility).toEqual(eligibility);
    expect(room.state().leaderboardEligibility).toEqual(eligibility);
    host.connection.close();
    expect(guest.member().host).toBe(true);
    expect(room.runningMatch()).toMatchObject({ leaderboardEligibility: eligibility, config: { seed: 0 } });
    advance(5000);
    room.setPing(guest.member().id, 10);
    room.checkDeadlines();
    expect(room.state().leaderboardEligibility).toEqual({ state: 'unranked', reason: 'substitute' });
    room.resume(owner, () => {});
    expect(owner.host).toBe(true);
    expect(room.runningMatch()).toMatchObject({ leaderboardEligibility: { state: 'unranked', reason: 'substitute' } });
    finishThroughPort(room);
    expect(room.state().leaderboardEligibility).toEqual({ state: 'unranked', reason: 'substitute' });
    expect(room.returnToLobby(guest.member().id, room.roundId!)).toBe(false);
    expect(room.returnToLobby(owner.id, room.roundId!)).toBe(true);
    expect(room.state().leaderboardEligibility).toEqual(eligibility);
  });
});

describe('lobby feedback', () => {
  it.each(LOBBY_FEEDBACK_PRESETS)('accepts the fixed %s preset without retaining it in room state', (preset) => {
    const { room, open } = roomHarness('public');
    const host = open('Anon-10004');
    const before = room.state();
    const summary = room.publicSummary();
    host.send({ type: 'lobbyFeedback', preset, lobbyRevision: room.lobbyRevision });
    expect(host.last('lobbyFeedback')).toEqual({ type: 'lobbyFeedback', playerId: host.member().id, preset, lobbyRevision: room.lobbyRevision });
    expect(room.state()).toEqual(before);
    expect(room.publicSummary()).toEqual(summary);
    expect(open('Anon-10034').last('lobbyFeedback')).toBeUndefined();
  });

  it('broadcasts player and spectator presets without changing readiness or the lobby', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const watcher = open('Anon-10022');
    watcher.send({ type: 'spectate', playerId: watcher.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    readyPlayers(room);
    const before = room.state();
    const first = { type: 'lobbyFeedback', preset: 'hi', lobbyRevision: room.lobbyRevision };
    const second = { type: 'lobbyFeedback', preset: 'goodLuck', lobbyRevision: room.lobbyRevision };
    guest.connection.handle(first);
    watcher.connection.handle(second);
    for (const client of [host, guest, watcher]) {
      expect(client.received.slice(-2)).toEqual([
        { ...first, playerId: guest.member().id },
        { ...second, playerId: watcher.member().id },
      ]);
    }
    expect(room.state()).toEqual(before);
    expect(room.canStart(host.member().id, room.lobbyRevision)).toBe(true);
  });

  it('allows one preset per member every three seconds without extending rejected cooldowns', () => {
    const { room, open, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const command = { type: 'lobbyFeedback', preset: 'oneMoment', lobbyRevision: room.lobbyRevision };
    host.connection.handle(command);
    expect(guest.received.at(-1)).toEqual({ ...command, playerId: host.member().id });
    const count = guest.received.length;
    advance(2999);
    host.connection.handle({ ...command, preset: 'letsGo' });
    expect(host.last('error')?.code).toBe('tooManyRequests');
    expect(guest.received).toHaveLength(count);
    advance(1);
    host.connection.handle({ ...command, preset: 'letsGo' });
    expect(guest.received.at(-1)).toEqual({ ...command, preset: 'letsGo', playerId: host.member().id });
    expect(guest.received).toHaveLength(count + 1);
  });

  it.each([true, false])('orders feedback and configuration atomically when feedback arrives first: %s', (feedbackFirst) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const member = guest.member();
    const revision = room.lobbyRevision;
    const feedback: ClientMessage = { type: 'lobbyFeedback', preset: 'hi', lobbyRevision: revision };
    const configure: ClientMessage = { type: 'configure', settings, lobbyRevision: revision };
    guest.received.length = 0;
    if (feedbackFirst) {
      guest.send(feedback);
      host.send(configure);
      expect(guest.received).toEqual([
        { ...feedback, playerId: member.id },
        { type: 'room', room: room.state() },
      ]);
      expect(room.sendLobbyFeedback(member.id, 'thanks', revision + 1)).toBe('tooManyRequests');
    } else {
      host.send(configure);
      guest.send(feedback);
      expect(guest.received.map((message) => message.type)).toEqual(['room', 'error']);
      expect(guest.last('error')?.code).toBe('staleRound');
      expect(guest.last('lobbyFeedback')).toBeUndefined();
      expect(room.sendLobbyFeedback(member.id, 'thanks', revision + 1)).toBeNull();
    }
    expect(room.lobbyRevision).toBe(revision + 1);
  });

  it('retains cooldown across seat changes, settings changes and replacement sockets', () => {
    const { room, open, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const membership = guest.member();
    guest.send({ type: 'lobbyFeedback', preset: 'hi', lobbyRevision: room.lobbyRevision });
    guest.send({ type: 'spectate', playerId: membership.id, spectator: true, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'configure', settings, lobbyRevision: room.lobbyRevision });
    const resumed = open('Anon-10008', membership.resumeToken);
    expect(resumed.member()).toBe(membership);
    expect(membership.id).toBe('s1');
    resumed.send({ type: 'lobbyFeedback', preset: 'thanks', lobbyRevision: room.lobbyRevision });
    expect(resumed.last('error')?.code).toBe('tooManyRequests');
    const count = host.received.length;
    advance(3000);
    guest.send({ type: 'lobbyFeedback', preset: 'niceOne', lobbyRevision: room.lobbyRevision });
    expect(host.received).toHaveLength(count);
    resumed.send({ type: 'lobbyFeedback', preset: 'thanks', lobbyRevision: room.lobbyRevision });
    expect(host.last('lobbyFeedback')).toEqual({ type: 'lobbyFeedback', preset: 'thanks', playerId: membership.id, lobbyRevision: room.lobbyRevision });
    expect(host.received).toHaveLength(count + 1);
  });

  it('checks humans, membership, revision, phase and disposal at the room boundary', () => {
    const { room, open, connect } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    host.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    const bot = room.state().players.find((player) => player.bot)!;
    expect(room.sendLobbyFeedback(bot.id, 'hi', room.lobbyRevision)).toBe('badRequest');
    expect(room.sendLobbyFeedback('missing', 'hi', room.lobbyRevision)).toBe('badRequest');
    expect(room.sendLobbyFeedback(host.member().id, 'hi', room.lobbyRevision - 1)).toBe('badRequest');
    const unjoined = connect();
    unjoined.send({ type: 'lobbyFeedback', preset: 'hi', lobbyRevision: room.lobbyRevision });
    expect(unjoined.last('error')).toBeDefined();
    host.send({ type: 'kick', playerId: guest.member().id, lobbyRevision: room.lobbyRevision });
    const before = host.received.length;
    guest.send({ type: 'lobbyFeedback', preset: 'hi', lobbyRevision: room.lobbyRevision });
    expect(host.received).toHaveLength(before);
    expect(host.last('lobbyFeedback')).toBeUndefined();
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    expect(room.sendLobbyFeedback(host.member().id, 'hi', room.lobbyRevision)).toBe('badRequest');
    host.send({ type: 'lobbyFeedback', preset: 'hi', lobbyRevision: room.lobbyRevision });
    expect(host.last('lobbyFeedback')).toBeUndefined();
    finishThroughPort(room);
    expect(room.sendLobbyFeedback(host.member().id, 'hi', room.lobbyRevision)).toBe('badRequest');
    host.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(host.last('lobbyFeedback')).toBeUndefined();
    expect(room.sendLobbyFeedback(host.member().id, 'hi', room.lobbyRevision)).toBeNull();
    room.dispose();
    expect(room.sendLobbyFeedback('p1', 'hi', room.lobbyRevision)).toBe('badRequest');
  });
});

describe('Team War rooms', () => {
  it.each([
    { matchMode: 'solo', extended: false, powers: false },
    { matchMode: 'coop', extended: false, powers: false },
    { matchMode: 'coop', extended: true, powers: false },
    { matchMode: 'versus', extended: false, powers: false },
    { matchMode: 'versusWar', extended: false, powers: false },
    { matchMode: 'versusWar', extended: false, powers: true },
    { matchMode: 'teamWar', extended: false, powers: false },
  ] as const)('retains authoritative Cosmic warnings through $matchMode recovery and rematch', (settings) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const clients = [host, guest];
    if (settings.matchMode === 'solo') guest.send({ type: 'spectate', playerId: guest.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    if (settings.matchMode === 'teamWar') clients.push(open('Anon-10029'), open('Anon-10030'));
    const cosmic: RoomSettings = { ...settings, gameMode: 'cosmic',
      ...(settings.matchMode === 'teamWar' ? { teamOrder: [2, 3, 0, 1] } : {}) };
    host.send({ type: 'configure', settings: cosmic, lobbyRevision: room.lobbyRevision });
    expect(host.last('error')).toBeUndefined();
    const clock = beginRound(room);
    for (const client of clients.filter((client) => !client.member().spectator)) {
      client.send({ type: 'input', matchId: room.roundId!, actions: ['hardDrop'] });
    }
    clock.tick(920);
    const initial = room.matchSnapshot!;
    expect(initial.gameMode).toBe('cosmic');
    expect(initial.boards.every((board) => board.cosmicWarning?.impactTick === 945)).toBe(true);
    const token = guest.member().resumeToken;
    guest.connection.close();
    const resumed = open('Anon-10008', token);
    expect(resumed.last('started')?.config).toMatchObject({ gameMode: 'cosmic', seed: 0, matchMode: settings.matchMode });
    expect(resumed.last('snapshot')?.snapshot).toEqual(initial);
    expect(room.configure(host.member().id, { ...cosmic, gameMode: 'marathon' }, room.lobbyRevision)).toBe(false);
    clock.tick(25);
    expect(resumed.last('snapshot')?.snapshot.boards.every((board) => board.cosmicWarning === null)).toBe(true);
    expect(resumed.last('snapshot')?.events.flatMap((board) => board.events).filter((event) => event.kind === 'cosmicImpact'))
      .toHaveLength(initial.boards.length);
    finishThroughPort(room);
    host.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(room.phase).toBe('lobby');
    beginRound(room);
    expect(room.matchConfig).toMatchObject({ gameMode: 'cosmic', matchMode: settings.matchMode });
    expect(room.matchSnapshot?.tick).toBe(0);
    expect(room.matchSnapshot?.boards.every((board) => board.cosmicWarning === null)).toBe(true);
  });

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'accepts Cosmic in online %s settings without custom hazard rules', (matchMode) => {
      const settings = { matchMode, gameMode: 'cosmic', extended: false, powers: false };
      expect(parseRoomSettings(settings)).toMatchObject(settings);
      for (const field of ['cosmic', 'hazardSeed', 'hazardInterval', 'chillLevel']) {
        expect(parseRoomSettings({ ...settings, [field]: 1 })).toBeNull();
      }
    },
  );

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'retains the selected Chill level through online %s reconnect and rematch', (matchMode) => {
      const { room, open } = roomHarness();
      const host = open('Anon-10004');
      const guest = matchMode === 'solo' ? null : open('Anon-10008');
      const watcher = matchMode === 'solo' ? open('Anon-10022') : null;
      if (watcher) watcher.send({ type: 'spectate', playerId: watcher.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
      if (matchMode === 'teamWar') { open('Anon-10029'); open('Anon-10030'); }
      const chill: RoomSettings = { matchMode, gameMode: 'chill', chillLevel: 5, extended: matchMode === 'coop', powers: matchMode === 'versusWar' };
      host.send({ type: 'configure', settings: chill, lobbyRevision: room.lobbyRevision });
      expect(host.last('error')).toBeUndefined();
      beginRound(room);
      const first = room.matchConfig!;
      expect(first).toMatchObject({ gameMode: 'chill', chillLevel: 5, matchMode });
      expect(room.matchSnapshot?.boards.every((board) => board.stats.level === 5)).toBe(true);
      expect(room.configure(host.member().id, { ...chill, chillLevel: 10 }, room.lobbyRevision)).toBe(false);
      const reconnecting = guest ?? host;
      const token = reconnecting.member().resumeToken;
      reconnecting.connection.close();
      const resumed = open(guest ? 'Anon-10008' : 'Anon-10004', token);
      expect(resumed.last('started')?.config).toMatchObject({ gameMode: 'chill', chillLevel: 5, seed: 0 });
      finishThroughPort(room);
      (guest ? host : resumed).send({ type: 'returnToLobby', matchId: room.roundId! });
      expect(room.phase).toBe('lobby');
      beginRound(room);
      expect(room.matchConfig?.chillLevel).toBe(5);
      expect(room.matchConfig?.matchId).not.toBe(first.matchId);
    },
  );

  it('limits Chill level edits to the current host and resets readiness only on changes', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const chill: RoomSettings = { ...settings, gameMode: 'chill' };
    host.send({ type: 'configure', settings: chill, lobbyRevision: room.lobbyRevision });
    expect(room.state().chillLevel).toBe(1);
    readyPlayers(room);
    const revision = room.lobbyRevision;
    host.send({ type: 'configure', settings: { ...chill, chillLevel: 1 }, lobbyRevision: revision });
    expect(room.lobbyRevision).toBe(revision);
    guest.send({ type: 'configure', settings: { ...chill, chillLevel: 5 }, lobbyRevision: revision });
    expect(guest.last('error')?.code).toBe('notHost');
    host.send({ type: 'configure', settings: { ...chill, chillLevel: 5 }, lobbyRevision: revision });
    expect(room.lobbyRevision).toBe(revision + 1);
    expect(room.state().players.every((player) => !player.ready)).toBe(true);
    host.send({ type: 'configure', settings: { ...chill, chillLevel: 10 }, lobbyRevision: revision });
    expect(host.last('error')?.code).toBe('staleRound');
    expect(room.state().chillLevel).toBe(5);
    host.send({ type: 'configure', settings, lobbyRevision: room.lobbyRevision });
    expect(room.state().chillLevel).toBeUndefined();
  });

  it.each([null, 0, -1, 21, 1.5, '5', true, {}, [], Infinity])('rejects invalid Chill level %j', (chillLevel) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const before = room.state();
    host.connection.handle({ type: 'configure', settings: { ...settings, gameMode: 'chill', chillLevel }, lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('badRequest');
    expect(room.state()).toEqual(before);
    host.connection.handle({ type: 'configure', settings: { ...settings, chillLevel: 5 }, lobbyRevision: room.lobbyRevision });
    expect(room.state()).toEqual(before);
  });

  it('requires four seats and preserves membership IDs through team reassignment', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    host.send({ type: 'configure', settings: teamSettings, lobbyRevision: room.lobbyRevision });
    readyPlayers(room);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('notReady');
    expect(room.phase).toBe('lobby');
    for (const difficulty of ['easy', 'normal'] as const) {
      host.send({ type: 'addBot', difficulty, lobbyRevision: room.lobbyRevision });
    }
    beginRound(room);
    expect(room.phase).toBe('playing');
    expect(room.matchConfig?.boards.map((board) => board.players.map((player) => player.id)))
      .toEqual([['p1', 'p3'], ['p2', 'p4']]);
    expect(guest.member().id).toBe('p2');
    expect(host.last('started')?.config.seed).toBe(0);
    expect(room.matchConfig?.boards[1].players[0].name).toBe('Anon-10008');
    expect(room.enqueue(guest.member().id, ['moveLeft'], room.roundId!)).toBe(true);
  });

  it.each([
    { teamOrder: [0, 0, 2, 3] }, { teamOrder: [0, 1, 2] }, { teamOrder: [0, 1, 2, 4] },
    { teamOrder: [0, 1, 2, 3.5] }, { teamOrder: null }, { teamOrder: '0,1,2,3' },
    { gameMode: 'blitz' }, { powers: true }, { extended: true },
  ])('rejects unsupported team settings %j', (invalid) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const before = room.state();
    host.connection.handle({ type: 'configure', settings: { ...teamSettings, ...invalid }, lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('badRequest');
    expect(room.state()).toEqual(before);
  });

  it('limits team edits to the host and current lobby revision, resetting readiness', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    host.send({ type: 'configure', settings: { ...teamSettings, teamOrder: [0, 1, 2, 3] }, lobbyRevision: room.lobbyRevision });
    readyPlayers(room);
    const revision = room.lobbyRevision;
    guest.send({ type: 'configure', settings: teamSettings, lobbyRevision: revision });
    expect(guest.last('error')?.code).toBe('notHost');
    host.send({ type: 'configure', settings: teamSettings, lobbyRevision: revision });
    expect(room.lobbyRevision).toBe(revision + 1);
    expect(room.state().players.every((player) => !player.ready)).toBe(true);
    host.send({ type: 'configure', settings: { ...teamSettings, teamOrder: [0, 1, 2, 3] }, lobbyRevision: revision });
    expect(host.last('error')?.code).toBe('staleRound');
    expect(room.state().teamOrder).toEqual(teamSettings.teamOrder);
    const copy = room.state();
    copy.teamOrder![0] = 3;
    expect(room.state().teamOrder).toEqual(teamSettings.teamOrder);
  });

  it('retains teams across reconnect and rematch, while preventing changes during play', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    open('Anon-10029');
    open('Anon-10030');
    host.send({ type: 'configure', settings: teamSettings, lobbyRevision: room.lobbyRevision });
    beginRound(room);
    const first = room.matchConfig!;
    const token = guest.member().resumeToken;
    guest.connection.close();
    const resumed = open('Anon-10008', token);
    expect(resumed.last('started')?.config.boards).toEqual(first.boards);
    expect(room.configure(host.member().id, { ...teamSettings, teamOrder: [0, 1, 2, 3] }, room.lobbyRevision)).toBe(false);
    finishThroughPort(room);
    host.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(room.state().teamOrder).toEqual(teamSettings.teamOrder);
    beginRound(room);
    expect(room.matchConfig?.boards).toEqual(first.boards);
    expect(room.matchConfig?.matchId).not.toBe(first.matchId);
  });

  it('lets each member change only their own role, never the host moving someone else', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const seat = guest.member().id;
    const revision = room.lobbyRevision;
    expect(room.setSpectator(host.member().id, seat, true, revision)).toBe(false);
    host.send({ type: 'spectate', playerId: seat, spectator: true, lobbyRevision: revision });
    expect(host.last('error')?.code).toBe('badRequest');
    expect(guest.member().spectator).toBe(false);
    expect(room.lobbyRevision).toBe(revision);

    guest.send({ type: 'spectate', playerId: seat, spectator: true, lobbyRevision: revision });
    expect(guest.member().spectator).toBe(true);
    const watching = guest.member().id;
    host.send({ type: 'spectate', playerId: watching, spectator: false, lobbyRevision: room.lobbyRevision });
    expect(guest.member().spectator).toBe(true);
    guest.send({ type: 'spectate', playerId: watching, spectator: false, lobbyRevision: room.lobbyRevision });
    expect(guest.member().spectator).toBe(false);
    // Outside Team War the host still cannot leave their own board for a watcher slot.
    host.send({ type: 'spectate', playerId: host.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    expect(host.member().spectator).toBe(false);
  });

  it('requires a second human for a spectator host to run four CPU seats without input authority', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    host.send({ type: 'configure', settings: teamSettings, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'spectate', playerId: host.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    expect(host.member().spectator).toBe(true);
    expect(host.member().host).toBe(true);
    for (let seat = 0; seat < 4; seat++) host.send({ type: 'addBot', difficulty: 'normal', lobbyRevision: room.lobbyRevision });
    expect(room.canStart(host.member().id, room.lobbyRevision)).toBe(false);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('notReady');
    expect(room.phase).toBe('lobby');
    const watcher = open('Anon-10022');
    expect(watcher.member().spectator).toBe(true);
    beginRound(room);
    expect(room.phase).toBe('playing');
    expect(room.matchConfig?.boards.flatMap((board) => board.players).every((player) => player.bot)).toBe(true);
    expect(room.enqueue(host.member().id, ['hardDrop'], room.roundId!)).toBe(false);
  });
});

describe('versioned and revision-bound lobby commands', () => {
  it.each(['solo', 'coop', 'versus', 'versusWar'] as const)('configures and starts an online Blitz %s round', (matchMode) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    if (matchMode !== 'solo') open('Anon-10008');
    else room.join('Anon-10022', () => {}, true);
    host.send({
      type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode, gameMode: 'blitz', extended: false, powers: false },
    });
    expect(host.last('error')).toBeUndefined();
    expect(room.state()).toMatchObject({ gameMode: 'blitz', matchMode });
    beginRound(room);
    expect(room.matchConfig).toMatchObject({ gameMode: 'blitz', matchMode });
    expect(host.last('started')?.config).toMatchObject({ gameMode: 'blitz', matchMode });
    expect(room.matchSnapshot).toMatchObject({ gameMode: 'blitz', matchMode, finished: false });
  });

  it.each([undefined, null, 1, 2, MIN_NETWORK_PROTOCOL_VERSION - 1, NETWORK_PROTOCOL_VERSION + 1, '3', NaN])('rejects protocol version %s before joining', (protocolVersion) => {
    const { room, connect } = roomHarness();
    const client = connect();
    client.connection.handle({ type: 'join', protocolVersion, code: room.code, nickname: 'Host' });
    expect(client.last('error')?.code).toBe('versionMismatch');
    expect(client.last('joined')).toBeUndefined();
    expect(room.playerCount).toBe(0);
  });

  it.each([MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION])('admits supported protocol version %s and echoes the negotiated version', (protocolVersion) => {
    const { room, connect } = roomHarness();
    const client = connect();
    client.connection.handle({ type: 'join', protocolVersion, code: room.code, nickname: 'Anon-10004' });
    expect(client.last('error')).toBeUndefined();
    expect(client.last('joined')).toMatchObject({
      protocolVersion,
      serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
    });
    expect(room.playerCount).toBe(1);
    expect(room.member('p1')?.protocolVersion).toBe(protocolVersion);
  });

  it('explicitly rejects an omitted protocol version and echoes the supported version', () => {
    const { room, connect, open } = roomHarness();
    const legacy = connect();
    legacy.connection.handle({ type: 'join', code: room.code, nickname: 'Old client' });
    expect(legacy.last('error')?.code).toBe('versionMismatch');
    const client = open('Anon-10004');
    expect(client.last('joined')?.protocolVersion).toBe(NETWORK_PROTOCOL_VERSION);
    expect(client.last('joined')?.room).toMatchObject({ phase: 'lobby', started: false, roundId: null });
  });

  const setupCommands = [
    { type: 'configure', settings },
    { type: 'ready', ready: true },
    { type: 'lobbyFeedback', preset: 'hi' },
    { type: 'spectate', playerId: 'p2', spectator: true },
    { type: 'addBot', difficulty: 'easy' },
    { type: 'removeBot', playerId: 'p2' },
    { type: 'kick', playerId: 'p2' },
    { type: 'start' },
  ];

  it.each(setupCommands)('rejects missing or malformed revisions on $type', (command) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    open('Anon-10008');
    const before = room.state();
    host.connection.handle(command);
    expect(host.last('error')?.code).toBe('badRequest');
    for (const lobbyRevision of [undefined, null, -1, 1.5, NaN, Infinity, '2', Number.MAX_SAFE_INTEGER + 1]) {
      host.connection.handle({ ...command, lobbyRevision });
      expect(host.last('error')?.code).toBe('badRequest');
      expect(room.state()).toEqual(before);
    }
  });

  it.each(setupCommands)('rejects stale revisions on $type without changing readiness', (command) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const previousRevision = room.lobbyRevision;
    open('Anon-10008');
    readyPlayers(room);
    const before = room.state();
    host.connection.handle({ ...command, lobbyRevision: previousRevision });
    expect(host.last('error')?.code).toBe('staleRound');
    expect(room.state()).toEqual(before);
  });

  it('requires every connected playing human, including the host, to ready up', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('notReady');
    host.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(room.phase).toBe('lobby');
    expect(host.last('error')?.code).toBe('notReady');
    guest.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    guest.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(guest.last('error')?.code).toBe('notHost');
    expect(room.phase).toBe('lobby');
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(room.phase).toBe('playing');
    expect(room.state()).toMatchObject({ started: true, roundId: host.last('started')?.config.matchId });
  });

  it.each([false, true])('requires two connected humans even with a ready host and CPU=%s', (withCpu) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    if (withCpu) host.send({ type: 'addBot', difficulty: 'normal', lobbyRevision: room.lobbyRevision });
    readyPlayers(room);
    expect(room.canStart(host.member().id, room.lobbyRevision)).toBe(false);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('notReady');
    expect(room.phase).toBe('lobby');
    expect(room.runningMatch()).toBeNull();

    const watcher = open('Anon-10022');
    watcher.send({ type: 'spectate', playerId: watcher.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    readyPlayers(room);
    expect(watcher.member().ready).toBe(false);
    expect(room.canStart(host.member().id, room.lobbyRevision)).toBe(true);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(room.phase).toBe('playing');
    expect(room.matchConfig?.boards.flatMap((board) => board.players)).toHaveLength(withCpu ? 2 : 1);
  });

  it.each([false, true])('does not count a disconnected human before starting (spectator=%s)', (spectator) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    if (spectator) guest.send({ type: 'spectate', playerId: guest.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    readyPlayers(room);
    expect(room.canStart(host.member().id, room.lobbyRevision)).toBe(true);
    const disconnected = room.state();
    disconnected.players.find((player) => player.id === guest.member().id)!.connected = false;
    expect(canStartRoomRound(disconnected)).toBe(false);
    guest.connection.close();
    readyPlayers(room);
    expect(room.canStart(host.member().id, room.lobbyRevision)).toBe(false);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('notReady');
    expect(room.phase).toBe('lobby');
  });

  it('auto-readies CPUs and does not let spectators block or ready for a round', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const watcher = open('Anon-10022');
    watcher.send({
      type: 'spectate', playerId: watcher.member().id, spectator: true, lobbyRevision: room.lobbyRevision,
    });
    host.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    expect(room.state().players.find((player) => player.bot)?.ready).toBe(true);
    watcher.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    expect(watcher.last('error')?.code).toBe('badRequest');
    host.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(room.phase).toBe('playing');
    expect(room.matchConfig?.boards.flatMap((board) => board.players)).toHaveLength(2);
  });

  it('invalidates readiness only when configuration, roster, or round changes', () => {
    const { room, open, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const revision = room.lobbyRevision;
    host.send({ type: 'ready', ready: true, lobbyRevision: revision });
    guest.send({ type: 'ready', ready: true, lobbyRevision: revision });
    expect(room.lobbyRevision).toBe(revision);
    guest.connection.heartbeat();
    advance(20);
    guest.send({ type: 'pong', id: guest.last('ping')!.id });
    expect(room.lobbyRevision).toBe(revision);
    expect(room.state().players.every((player) => player.ready)).toBe(true);
    const token = guest.member().resumeToken;
    open('Anon-10008', token);
    expect(room.lobbyRevision).toBe(revision);
    host.send({ type: 'configure', settings, lobbyRevision: revision });
    expect(room.lobbyRevision).toBe(revision + 1);
    expect(room.state().players.every((player) => !player.ready)).toBe(true);
    readyPlayers(room);
    host.send({ type: 'configure', settings, lobbyRevision: room.lobbyRevision });
    expect(room.lobbyRevision).toBe(revision + 1);
    expect(room.state().players.every((player) => player.ready)).toBe(true);
    host.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });
    expect(room.lobbyRevision).toBe(revision + 2);
    expect(room.state().players.filter((player) => !player.bot).every((player) => !player.ready)).toBe(true);
  });

  it('also checks revisions and roles at the room authority boundary', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004').member();
    const guest = open('Anon-10008').member();
    const stale = room.lobbyRevision - 1;
    expect(room.configure(host.id, settings, stale)).toBe(false);
    expect(room.addBot(host.id, { difficulty: 'easy' }, stale)).toBe(false);
    expect(room.removeBot(host.id, guest.id, stale)).toBe(false);
    expect(room.setSpectator(guest.id, guest.id, true, stale)).toBe(false);
    expect(room.setReady(guest.id, true, stale)).toBe(false);
    expect(room.configure(guest.id, settings, room.lobbyRevision)).toBe(false);
    readyPlayers(room);
    expect(startMatch(room, host.id, stale, manualClock())).toBe(false);
    expect(room.phase).toBe('lobby');
  });
});

describe('room visibility, admission and host kicks', () => {
  it('lists only live public rooms with playing or watching capacity, without private membership data', () => {
    const { room, registry, open, advance } = roomHarness('public');
    expect(registry.publicRooms()).toEqual([]);
    const host = open('Anon-10004', undefined, 'private-identity');
    host.send({ type: 'configure', settings, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    const other = open('Anon-10009');
    open('Anon-10030');
    open('Anon-10031');
    open('Anon-10027');
    expect(registry.publicRooms()).toEqual([{
      ...settings, code: room.code, name: room.name, phase: 'lobby', playerCount: 6, spectatorCount: 0, maxPlayers: 6, maxSpectators: 5,
    }]);
    expect(JSON.stringify(registry.publicRooms())).not.toMatch(/private-identity|resumeToken|players|Host/);
    const watchers = Array.from({ length: 5 }, (_, index) => open(`Anon-2000${index}`));
    expect(registry.publicRooms()).toEqual([]);
    watchers[0].send({ type: 'leave' });
    expect(registry.publicRooms()[0]?.spectatorCount).toBe(4);
    beginRound(room);
    other.connection.close();
    expect(registry.publicRooms()[0]).toMatchObject({ phase: 'playing', playerCount: 6 });
    finishThroughPort(room);
    expect(registry.publicRooms()[0]?.phase).toBe('results');
    host.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(registry.publicRooms()[0]).toMatchObject({ phase: 'lobby', playerCount: 5 });
    advance(ROOM_IDLE_MS + 1);
    expect(registry.publicRooms()).toEqual([]);
    room.touch();
    expect(registry.publicRooms()).toHaveLength(1);
    registry.delete(room.code);
    expect(registry.publicRooms()).toEqual([]);
  });

  it('does not publish private rooms or public rooms whose humans all disconnected', () => {
    const privateHarness = roomHarness();
    privateHarness.open('Anon-10035');
    expect(privateHarness.registry.publicRooms()).toEqual([]);
    const { room, registry, open } = roomHarness('public');
    const host = open('Anon-10004');
    const watcher = room.join('Anon-10022', () => {}, true);
    beginRound(room);
    room.remove(watcher.id);
    host.connection.close();
    expect(registry.publicRooms()).toEqual([]);
    expect(room.playerCount).toBe(1);
  });

  it('defaults to private and keeps public visibility out of mutable match settings', () => {
    const { room, registry, open } = roomHarness();
    const host = open('Anon-10004');
    expect(room.state().visibility).toBe('private');
    expect(room.state().name).toBeNull();
    host.connection.handle({ type: 'configure', lobbyRevision: room.lobbyRevision, settings: { ...settings, visibility: 'public' } });
    expect(host.last('error')?.code).toBe('badRequest');
    registry.delete(room.code);
    const publicRoom = registry.create('public');
    expect(publicRoom.state().visibility).toBe('public');
  });

  it('generates a public name that cannot be configured and survives rounds and host changes', () => {
    const { room, open } = roomHarness('public');
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const name = room.name;
    expect(name).toMatch(/^[A-Za-z]+ [A-Za-z]+(?: \d+)?$/);
    expect(name).not.toBe(room.code);
    host.connection.handle({ type: 'configure', settings: { ...settings, name: 'Chosen name' }, lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('badRequest');
    beginRound(room);
    finishThroughPort(room);
    host.send({ type: 'leave' });
    expect(guest.member().host).toBe(true);
    guest.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(room.state().name).toBe(name);
    expect(room.publicSummary()?.name).toBe(name);
  });

  it('honors explicit watching even with player seats free and never silently converts a player join', () => {
    const { room, open, connect } = roomHarness();
    open('Anon-10004');
    const watcher = connect();
    watcher.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10022', role: 'spectator' });
    expect(watcher.member().spectator).toBe(true);
    open('Anon-10028');
    open('Anon-10029');
    open('Anon-10030');
    open('Anon-10031');
    open('Anon-10027');
    const player = connect();
    player.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10012', role: 'player' });
    expect(player.last('error')?.code).toBe('roomFull');
    expect(player.last('joined')).toBeUndefined();
    expect(open('Anon-10036').member().spectator).toBe(true);
    beginRound(room);
    const late = connect();
    late.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10016', role: 'player' });
    expect(late.last('error')?.code).toBe('roomStarted');
  });

  it.each(['private', 'public'] as const)('kicks and blocks identity/token without relying on eviction delivery in a %s room', (visibility) => {
    const { room, open, connect } = roomHarness(visibility);
    const host = open('Anon-10004');
    const guest = open('Anon-10008', undefined, 'guest-browser');
    const removed = guest.member();
    readyPlayers(room);
    host.send({ type: 'kick', playerId: removed.id, lobbyRevision: room.lobbyRevision });
    expect(guest.last('error')?.code).toBe('kicked');
    expect(room.memberByToken(removed.resumeToken)).toBeUndefined();
    expect(room.state().players).toHaveLength(1);
    expect(host.member().ready).toBe(false);
    for (const identity of [{ resumeToken: removed.resumeToken }, { clientId: 'guest-browser' }]) {
      const retry = connect();
      retry.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10037', ...identity });
      expect(retry.last('error')?.code).toBe('kicked');
      expect(retry.last('joined')).toBeUndefined();
    }
    const replacement = open('Anon-10038');
    guest.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    guest.connection.close();
    expect(replacement.member().connected).toBe(true);
    expect(replacement.member().ready).toBe(false);
    expect(room.resume(removed, vi.fn())).toBe(false);
    beginRound(room);
    finishThroughPort(room);
    host.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(room.isBlocked('guest-browser', removed.resumeToken)).toBe(true);
  });

  it('bounds room-lifetime kick records without forgetting an earlier block', () => {
    const { room, open } = roomHarness('public');
    const host = open('Anon-10004').member();
    for (let index = 0; index < 256; index++) {
      const member = room.join(`Guest ${index}`, vi.fn(), false, { clientId: `browser-${index}` });
      expect(room.kick(host.id, member.id, room.lobbyRevision)).toBe(true);
    }
    const next = room.join('Next guest', vi.fn());
    expect(room.kick(host.id, next.id, room.lobbyRevision)).toBe(false);
    expect(room.isBlocked('browser-0')).toBe(true);
    expect(room.member(next.id)).toBe(next);
  });

  it('only permits the connected current host to kick another human in the current lobby', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    guest.send({ type: 'kick', playerId: host.member().id, lobbyRevision: room.lobbyRevision });
    expect(guest.last('error')?.code).toBe('notHost');
    expect(room.kick(host.member().id, host.member().id, room.lobbyRevision)).toBe(false);
    host.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    const bot = room.state().players.find((player) => player.bot)!;
    expect(room.kick(host.member().id, bot.id, room.lobbyRevision)).toBe(false);
    const revision = room.lobbyRevision;
    const oldSeat = guest.member().id;
    guest.send({ type: 'spectate', playerId: oldSeat, spectator: true, lobbyRevision: revision });
    expect(room.kick(host.member().id, oldSeat, revision)).toBe(false);
    const spectator = guest.member();
    expect(room.kick(host.member().id, spectator.id, room.lobbyRevision)).toBe(true);
    const next = open('Anon-10039');
    beginRound(room);
    expect(room.kick(host.member().id, next.member().id, room.lobbyRevision)).toBe(false);
    finishThroughPort(room);
    expect(room.kick(host.member().id, next.member().id, room.lobbyRevision)).toBe(false);
    expect(room.isBlocked(undefined, next.member().resumeToken)).toBe(false);
  });
});

describe('persistent authoritative room rounds', () => {
  it('retains individual rotation modes across seat changes, reconnects and rematches', () => {
    const { room, open, connect } = roomHarness();
    const host = open('Anon-10004');
    const departing = open('Anon-10040');
    const stable = connect();
    stable.send({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
      nickname: 'Anon-10041', rotationMode: 'stable',
    });
    const token = stable.member().resumeToken;
    stable.send({ type: 'spectate', playerId: stable.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    departing.send({ type: 'leave' });
    stable.send({ type: 'spectate', playerId: stable.member().id, spectator: false, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'configure', settings, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    beginRound(room);
    const modes = () => room.matchConfig!.boards.flatMap((board) => board.players.map((player) => player.config?.rotationMode));
    expect(modes()).toEqual(['srs', 'stable', 'srs']);
    const first = room.matchConfig!;
    stable.connection.close();
    const resumed = connect();
    resumed.send({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
      nickname: 'Anon-10041', resumeToken: token, rotationMode: 'srs',
    });
    expect(resumed.member().rotationMode).toBe('stable');
    expect(resumed.last('started')!.config.boards[0].players[1].config?.rotationMode).toBe('stable');
    expect(resumed.last('started')!.config.seed).toBe(0);
    const completed = finishThroughPort(room).round;
    host.send({ type: 'returnToLobby', matchId: first.matchId });
    beginRound(room);
    expect(modes()).toEqual(['srs', 'stable', 'srs']);
    expect(completed.config).toEqual(first);
    expect(room.roundId).not.toBe(first.matchId);
  });

  it('plays two rounds with one code and distinct IDs and seeds, retaining the party and CPU choices', () => {
    const { room, registry, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const watcher = open('Anon-10022');
    watcher.send({ type: 'spectate', playerId: watcher.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });
    host.send({ type: 'configure', settings, lobbyRevision: room.lobbyRevision });
    const members = [host.member(), guest.member(), watcher.member()];
    const firstClock = beginRound(room);
    const first = room.matchConfig!;
    const { snapshot } = finishThroughPort(room);
    expect(firstClock.running).toBe(false);
    expect(registry.get(room.code)).toBe(room);
    expect(room.state()).toMatchObject({ phase: 'results', started: false, roundId: first.matchId });
    expect(room.matchConfig).toBe(first);
    expect(room.matchSnapshot).toEqual(snapshot);
    expect(host.last('ended')).toEqual({ type: 'ended', matchId: first.matchId });
    guest.send({ type: 'returnToLobby', matchId: first.matchId });
    expect(guest.last('error')?.code).toBe('notHost');
    host.send({ type: 'returnToLobby', matchId: 'not-the-completed-round' });
    expect(host.last('error')?.code).toBe('staleRound');
    host.send({ type: 'returnToLobby', matchId: first.matchId });
    expect(room.state()).toMatchObject({ ...settings, phase: 'lobby', started: false, roundId: null });
    expect(room.matchSnapshot).toBeNull();
    expect(room.matchConfig).toBeNull();
    expect(room.state().players.filter((player) => !player.bot).every((player) => !player.ready)).toBe(true);
    expect(room.state().players.find((player) => player.bot)).toMatchObject({ ready: true, bot: { difficulty: 'hard' } });
    expect([host.member(), guest.member(), watcher.member()]).toEqual(members);
    const secondClock = beginRound(room);
    expect(secondClock.running).toBe(true);
    expect(room.code).toBe(registry.get(room.code)?.code);
    expect(room.roundId).not.toBe(first.matchId);
    expect(room.matchConfig?.seed).not.toBe(first.seed);
    expect(room.matchSnapshot?.tick).toBe(0);
    expect(host.last('started')?.config.seed).toBe(0);
  });

  it('does not reuse a match identity when a room code is reused by another registry', () => {
    const first = roomHarness();
    first.open('Anon-10042');
    first.room.join('Anon-10022', () => {}, true);
    beginRound(first.room);
    const firstId = first.room.roundId;
    first.registry.delete(first.room.code);
    const restarted = roomHarness();
    restarted.open('Anon-10028');
    restarted.room.join('Anon-10022', () => {}, true);
    expect(restarted.room.code).toBe(first.room.code);
    beginRound(restarted.room);
    expect(restarted.room.roundId).not.toBe(firstId);
    expect(restarted.room.roundId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('uses the real final tick to retain results and stop only that simulation', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    const finished = vi.fn();
    const clock = beginRound(room, finished);
    const matchId = room.roundId!;
    for (let index = 0; index < 1_000 && room.started; index++) {
      room.enqueue(host.member().id, ['hardDrop'], matchId);
      clock.tick(1);
    }
    expect(room.phase).toBe('results');
    expect(room.matchSnapshot?.finished).toBe(true);
    expect(finished).toHaveBeenCalledTimes(1);
    expect(clock.running).toBe(false);
    const late = open('Anon-10043');
    expect(late.last('snapshot')?.snapshot).toEqual(room.matchSnapshot);
    expect(late.last('ended')).toEqual({ type: 'ended', matchId });
    expect(late.member().spectator).toBe(true);
  });

  it('rejects missing and stale round input rather than spending the new round budget', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    const oldId = room.roundId!;
    host.send({ type: 'input', matchId: oldId, actions: Array.from({ length: 240 }, () => 'moveDown') });
    finishThroughPort(room);
    host.send({ type: 'returnToLobby', matchId: oldId });
    beginRound(room);
    const enqueue = vi.spyOn(room, 'enqueue');
    for (const matchId of [undefined, null, 5, '', 'x'.repeat(129)]) {
      host.connection.handle({ type: 'input', matchId, actions: ['hardDrop'] });
      expect(host.last('error')?.code).toBe('badRequest');
    }
    host.connection.handle({ type: 'input', actions: ['hardDrop'] });
    expect(host.last('error')?.code).toBe('badRequest');
    host.send({ type: 'input', matchId: oldId, actions: ['hardDrop'] });
    expect(host.last('error')?.code).toBe('staleRound');
    expect(enqueue).not.toHaveBeenCalled();
    expect(room.enqueue(host.member().id, ['hardDrop'], oldId)).toBe(false);
    host.send({ type: 'input', matchId: room.roundId!, actions: ['moveRight'] });
    expect(enqueue).toHaveBeenLastCalledWith(host.member().id, ['moveRight'], room.roundId, undefined);
  });

  it('does not let old ports, final frames, clocks, or callbacks overwrite the next round', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    const firstClock = beginRound(room);
    const { snapshot, port, ended } = finishThroughPort(room);
    host.send({ type: 'returnToLobby', matchId: snapshot.matchId });
    const secondClock = beginRound(room);
    const current = room.matchConfig!;
    host.received.length = 0;
    firstClock.staleTick();
    port.post({ type: 'snapshot', snapshot: { ...snapshot, tick: snapshot.tick + 100 }, events: [] });
    expect(room.finishRound(snapshot.matchId, snapshot)).toBeNull();
    expect(room.acceptSnapshot(snapshot.matchId, snapshot)).toBe(false);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(host.received).toEqual([]);
    expect(room.matchConfig).toBe(current);
    expect(secondClock.running).toBe(true);
    secondClock.tick(3);
    expect(host.last('snapshot')?.snapshot).toMatchObject({ matchId: current.matchId, tick: 3 });
    host.send({ type: 'returnToLobby', matchId: snapshot.matchId });
    expect(host.last('error')?.code).toBe('staleRound');
    expect(room.phase).toBe('playing');
  });

  it('disposes each round host once before allocating the next round', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    const handled = vi.spyOn(MatchHost.prototype, 'handle');
    beginRound(room);
    const firstId = room.roundId!;
    finishThroughPort(room);
    expect(handled.mock.calls.filter(([message]) => message.type === 'dispose')).toHaveLength(1);
    host.send({ type: 'returnToLobby', matchId: firstId });
    expect(handled.mock.calls.filter(([message]) => message.type === 'dispose')).toHaveLength(1);
    beginRound(room);
    expect(room.roundId).not.toBe(firstId);
    room.dispose();
    expect(handled.mock.calls.filter(([message]) => message.type === 'dispose')).toHaveLength(2);
  });

  it('finishes safely even if a result callback immediately starts another round and throws', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    const nextClock = manualClock();
    let nextId: string | null = null;
    const callback = vi.fn((round) => {
      expect(room.returnToLobby(host.member().id, round.config.matchId)).toBe(true);
      readyPlayers(room);
      expect(startMatch(room, host.member().id, room.lobbyRevision, nextClock)).toBe(true);
      nextId = room.roundId;
      throw new Error('score service callback failed');
    });
    const firstClock = beginRound(room, callback);
    const firstId = room.roundId!;
    for (let index = 0; index < 1_000 && room.roundId === firstId; index++) {
      room.enqueue(host.member().id, ['hardDrop'], firstId);
      expect(() => firstClock.tick(1)).not.toThrow();
    }
    expect(callback).toHaveBeenCalledTimes(1);
    expect(nextId).not.toBeNull();
    expect(room.roundId).toBe(nextId);
    expect(room.phase).toBe('playing');
    expect(nextClock.running).toBe(true);
    firstClock.staleTick();
    expect(nextClock.running).toBe(true);
  });

  it('captures configurations, participant names, and owned final snapshot buffers', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    readyPlayers(room);
    const config = room.buildConfig();
    const engine = new MatchHost({ post: () => {} }, manualClock());
    expect(room.start(host.member().id, engine, config, room.lobbyRevision)).toBe(true);
    config.boards[0]!.players[0]!.name = 'Forged after start';
    expect(room.matchConfig?.boards[0]?.players[0]?.name).toBe('Anon-10004');
    expect(Object.isFrozen(room.matchConfig?.boards[0]?.players[0])).toBe(true);
    room.dispose();
  });

  it('retains an immutable final snapshot independently of both frame and callback buffers', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    const { snapshot, round } = finishThroughPort(room);
    const originalCell = room.matchSnapshot!.boards[0]!.cells[0];
    snapshot.boards[0]!.cells[0] = 7;
    snapshot.boards[0]!.stats.score = 999_999;
    round.snapshot.boards[0]!.cells[0] = 6;
    host.member().name = 'Changed later';
    expect(room.matchSnapshot!.boards[0]!.cells[0]).toBe(originalCell);
    expect(room.matchSnapshot!.boards[0]!.stats.score).not.toBe(999_999);
    expect(round.participants).toEqual([{ playerId: 'p1', name: 'Anon-10004' }]);
    expect(Object.isFrozen(round.participants[0])).toBe(true);
  });
});

describe('round control attribution', () => {
  it.each([
    { hostActions: 4, guestActions: 3, expected: 'touch' },
    { hostActions: 6, guestActions: 2, expected: 'keyboard' },
  ])('uses all human action totals, not host-only or per-player votes: $expected', ({ hostActions, guestActions, expected }) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guests = [open('Anon-10008'), open('Anon-10044')];
    host.send({ type: 'configure', settings, lobbyRevision: room.lobbyRevision });
    beginRound(room);
    const matchId = room.roundId!;
    host.send({
      type: 'input', matchId,
      actions: Array.from({ length: hostActions }, () => 'moveLeft'),
      controlTypes: Array.from({ length: hostActions }, () => 'keyboard'),
    });
    for (const guest of guests) {
      guest.send({
        type: 'input', matchId,
        actions: Array.from({ length: guestActions }, () => 'moveDown'),
        controlTypes: Array.from({ length: guestActions }, () => 'touch'),
      });
    }
    expect(finishThroughPort(room).round.controlType).toBe(expected);
  });

  it.each(['coop', 'versus'] as const)('counts only the scoring well for %s ties, excluding release cleanup', (matchMode) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    host.send({ type: 'configure', settings: { ...settings, matchMode, extended: matchMode === 'coop' }, lobbyRevision: room.lobbyRevision });
    beginRound(room);
    const matchId = room.roundId!;
    host.send({
      type: 'input', matchId, actions: ['moveLeft', 'moveRight'], controlTypes: ['keyboard', 'keyboard'],
    });
    guest.send({ type: 'input', matchId, actions: ['moveDown', 'hardDrop'], controlTypes: ['touch', 'touch'] });
    host.send({
      type: 'input', matchId, actions: ['softDropStop', 'softDropStop', 'softDropStop'],
      controlTypes: ['gamepad', 'gamepad', 'gamepad'],
    });
    expect(finishThroughPort(room).round.controlType).toBe(matchMode === 'coop' ? 'touch' : 'keyboard');
  });

  it.each(['coop', 'versus'] as const)('counts unknown %s actions only when they belong to the scoring well', (matchMode) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    host.send({ type: 'configure', settings: { ...settings, matchMode, extended: matchMode === 'coop' }, lobbyRevision: room.lobbyRevision });
    beginRound(room);
    const matchId = room.roundId!;
    host.send({ type: 'input', matchId, actions: ['moveLeft', 'moveRight'], controlTypes: ['touch', 'touch'] });
    guest.send({ type: 'input', matchId, actions: ['moveLeft', 'moveRight', 'hardDrop'] });
    expect(finishThroughPort(room).round.controlType).toBe(matchMode === 'coop' ? 'unknown' : 'touch');
  });

  it.each([false, true])('defaults to unknown with no counted input (cleanup only: %s)', (cleanup) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    if (cleanup) {
      host.send({
        type: 'input', matchId: room.roundId!, actions: ['softDropStop'], controlTypes: ['gamepad'],
      });
    }
    expect(finishThroughPort(room).round.controlType).toBe('unknown');
  });

  it('retains usage through disconnect, reconnect, and host transfer while revoking replaced sockets', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const member = host.member();
    beginRound(room);
    const matchId = room.roundId!;
    host.send({
      type: 'input', matchId, actions: ['moveLeft', 'moveRight', 'hardDrop'],
      controlTypes: ['keyboard', 'keyboard', 'keyboard'],
    });
    host.connection.close();
    expect(guest.member().host).toBe(true);
    expect(room.enqueue(member.id, ['hardDrop'], matchId, ['gamepad'])).toBe(false);
    const resumed = open('Anon-10004', member.resumeToken);
    expect(resumed.member()).toBe(member);
    guest.send({
      type: 'input', matchId, actions: ['moveLeft', 'moveRight', 'hardDrop'],
      controlTypes: ['touch', 'touch', 'touch'],
    });
    resumed.send({ type: 'input', matchId, actions: ['moveLeft'], controlTypes: ['keyboard'] });
    open('Anon-10004', member.resumeToken);
    resumed.send({
      type: 'input', matchId, actions: Array(10).fill('hardDrop'), controlTypes: Array(10).fill('gamepad'),
    });
    expect(resumed.last('error')?.code).toBe('badRequest');
    expect(finishThroughPort(room).round.controlType).toBe('keyboard');
  });

  it('does not attribute spectator, bot, removed, or stale-round input', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const removed = open('Anon-10045').member();
    host.send({ type: 'addBot', difficulty: 'easy', lobbyRevision: room.lobbyRevision });
    beginRound(room);
    const matchId = room.roundId!;
    const watcher = open('Anon-10022');
    const bot = room.state().players.find((player) => player.bot)!;
    room.remove(removed.id);
    for (const playerId of [watcher.member().id, bot.id, removed.id, 'missing-player']) {
      expect(room.enqueue(playerId, ['hardDrop'], matchId, ['gamepad'])).toBe(false);
    }
    watcher.send({ type: 'input', matchId, actions: ['hardDrop'], controlTypes: ['touch'] });
    expect(watcher.last('error')?.code).toBe('badRequest');
    expect(room.enqueue(host.member().id, ['hardDrop'], 'another-round', ['keyboard'])).toBe(false);
    expect(finishThroughPort(room).round.controlType).toBe('unknown');
  });

  it('freezes final attribution and starts each rematch with fresh totals', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    const firstId = room.roundId!;
    host.send({
      type: 'input', matchId: firstId, actions: ['moveDown', 'hardDrop'], controlTypes: ['touch', 'touch'],
    });
    const first = finishThroughPort(room).round;
    expect(first.controlType).toBe('touch');
    expect(Object.isFrozen(first)).toBe(true);
    expect(Reflect.set(first, 'controlType', 'gamepad')).toBe(false);
    expect(room.enqueue(host.member().id, ['hardDrop'], firstId, ['gamepad'])).toBe(false);
    host.send({ type: 'returnToLobby', matchId: firstId });
    expect(room.enqueue(host.member().id, ['hardDrop'], firstId, ['gamepad'])).toBe(false);
    beginRound(room);
    host.send({ type: 'input', matchId: firstId, actions: ['hardDrop'], controlTypes: ['gamepad'] });
    expect(host.last('error')?.code).toBe('staleRound');
    host.send({ type: 'input', matchId: room.roundId!, actions: ['moveLeft'], controlTypes: ['keyboard'] });
    const second = finishThroughPort(room).round;
    expect(second.controlType).toBe('keyboard');
    expect(first.controlType).toBe('touch');
    host.send({ type: 'returnToLobby', matchId: second.config.matchId });
    beginRound(room);
    expect(finishThroughPort(room).round.controlType).toBe('unknown');
    expect(second.controlType).toBe('keyboard');
  });
});

describe('round membership, catch-up, and reclamation', () => {
  it('restores a reduced-capacity lobby with sparse seat IDs and rejects invalid limits or occupancy', () => {
    const source = roomHarness();
    const host = source.open('Anon-10004');
    const guests = Array.from({ length: 5 }, (_, index) => source.open(`Anon-2100${index}`));
    for (const guest of guests.slice(0, -1)) guest.send({ type: 'leave' });
    expect(guests[4].member().id).toBe('p6');
    expect(source.room.configure(host.member().id, { ...settings, playerLimit: 2 }, source.room.lobbyRevision)).toBe(true);
    const checkpoint = JSON.parse(JSON.stringify(source.room.freezeForHandoff())) as ReturnType<Room['freezeForHandoff']>;
    const restore = (saved = checkpoint) => {
      const restored = Room.restore(saved, { code: source.room.code, randomInt: () => 1, token: () => 'restored', now: source.getNow });
      onTestFinished(() => restored.dispose());
      return restored;
    };
    const restored = restore();
    expect(restored.state()).toMatchObject({ playerLimit: 2, maxPlayers: 2 });
    expect(restored.state().players.map((player) => player.id)).toEqual(['p1', 'p6']);
    expect(restored.isFull).toBe(true);
    expect(() => restore({ ...checkpoint, settings: { ...checkpoint.settings, playerLimit: 1 } })).toThrow();
    expect(() => restore({ ...checkpoint, members: [...checkpoint.members,
      { ...checkpoint.members[1], id: 'p2', resumeToken: 'extra-token' }],
    })).toThrow();
    expect(() => restore({ ...checkpoint, members: checkpoint.members.map((member) => ({ ...member, protocolVersion: MIN_NETWORK_PROTOCOL_VERSION - 1 })) })).toThrow();
    const legacy = structuredClone(checkpoint);
    delete legacy.settings.playerLimit;
    expect(restore(legacy).state().maxPlayers).toBe(6);
  });

  it('keeps a signed-in member\'s private profile account across a handover and refuses malformed ones', () => {
    let token = 0;
    const room = new Room({ code: 'ABCDEF', randomInt: () => 1, token: () => `token-${token++}`, now: () => 0 });
    onTestFinished(() => room.dispose());
    room.join('AlexM', () => {}, false, {
      clientId: googleOwnerId('profile-owner'), accountSessionId: 'profile-session-123456', profileAccount: 'P'.repeat(22), leaderboardName: 'AlexM',
    });
    expect(JSON.stringify(room.state())).not.toContain('P'.repeat(22));
    const checkpoint = JSON.parse(JSON.stringify(room.freezeForHandoff())) as ReturnType<Room['freezeForHandoff']>;
    const restore = (saved = checkpoint) => {
      const restored = Room.restore(saved, { code: 'ABCDEF', randomInt: () => 1, token: () => 'restored', now: () => 0 });
      onTestFinished(() => restored.dispose());
      return restored;
    };
    expect(restore().member('p1')?.profileAccount).toBe('P'.repeat(22));
    expect(() => restore({ ...checkpoint, members: checkpoint.members.map((member) => ({ ...member, profileAccount: 'short' })) })).toThrow();
    expect(() => restore({ ...checkpoint, members: checkpoint.members.map(({ accountSessionId: _session, ...member }) => member) })).toThrow();
  });

  it('freezes, JSON-round-trips, restores, and resumes only retained room members', () => {
    const source = roomHarness();
    const host = source.open('Anon-10004');
    const guest = source.open('Anon-10008');
    const watcher = source.room.join('Anon-10022', () => {}, true);
    const sourceClock = beginRound(source.room);
    sourceClock.tick(2);
    const matchId = source.room.roundId!;
    const checkpoint = JSON.parse(JSON.stringify(source.registry.freezeForHandoff())) as RoomRegistryCheckpoint;

    expect(source.registry.maintenance).toBe(true);
    expect(sourceClock.running).toBe(false);
    expect(source.room.enqueue(host.member().id, ['moveLeft'], matchId)).toBe(false);
    const errorsBefore = host.received.filter((message) => message.type === 'error').length;
    host.send({ type: 'input', matchId, actions: ['moveLeft'] });
    expect(host.received.filter((message) => message.type === 'error')).toHaveLength(errorsBefore);

    const restoredClock = manualClock();
    const target = new RoomRegistry({
      shardId: 0, randomInt: () => 5, token: () => 'new-token', now: source.getNow,
      createClock: () => restoredClock,
    });
    target.restoreFromHandoff(checkpoint);
    const restoredRoom = target.get(source.room.code)!;
    expect(target.maintenance).toBe(true);
    expect(restoredRoom.matchSnapshot?.tick).toBe(2);
    expect(restoredRoom.member('p1')?.name).toBe('Anon-10004');
    expect(restoredRoom.member('p1')?.host).toBe(true);
    expect(restoredRoom.memberByToken(watcher.resumeToken)?.spectator).toBe(true);

    target.resumeAfterHandoff();
    const resumedConnections: Connection[] = [];
    const join = (nickname: string, token: string, role: 'player' | 'spectator') => {
      const connection = new Connection({ registry: target, now: source.getNow }, () => {});
      resumedConnections.push(connection);
      connection.handle({
        type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: restoredRoom.code, nickname, role,
        resumeToken: token, resumeMatchId: matchId, resumeGeneration: 0,
      });
      return connection;
    };
    const returnedHost = join('Forged host name', host.member().resumeToken, 'player');
    const returnedGuest = join('Forged guest name', guest.member().resumeToken, 'player');
    const returnedWatcher = join('Anon-10022', watcher.resumeToken, 'spectator');
    expect(returnedHost.joined && returnedGuest.joined && returnedWatcher.joined).toBe(true);
    expect(restoredRoom.member('p1')?.name).toBe('Anon-10004');
    expect(restoredRoom.member(watcher.id)?.spectator).toBe(true);
    expect(restoredRoom.enqueue(watcher.id, ['hardDrop'], matchId)).toBe(false);
    expect(restoredClock.running).toBe(true);

    const unknownMessages: ServerMessage[] = [];
    const unknown = new Connection({ registry: target, now: source.getNow }, (message) => unknownMessages.push(message));
    unknown.handle({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: restoredRoom.code, nickname: 'New viewer',
      role: 'spectator', resumeToken: 'unknown-token', resumeMatchId: matchId, resumeGeneration: 0, rejoin: true,
    });
    expect(unknown.joined).toBe(false);
    expect(unknownMessages).toContainEqual(expect.objectContaining({ type: 'error', code: 'resumeUnavailable' }));
    expect(restoredRoom.state().players.find((player) => player.name === 'New viewer')).toBeUndefined();

    source.registry.retireAfterHandoff();
    expect(restoredRoom.member('p2')?.connected).toBe(true);
    expect(restoredRoom.enqueue('p2', ['moveRight'], matchId)).toBe(true);
    restoredClock.tick(1);
    expect(restoredRoom.matchSnapshot?.tick).toBe(3);
    resumedConnections.forEach((connection) => connection.close());
    unknown.close();
    target.delete(restoredRoom.code);
  });

  it('preserves a pending shared-well takeover deadline across the return barrier', () => {
    const source = roomHarness();
    const host = source.open('Anon-10004');
    const guest = source.open('Anon-10008');
    expect(source.room.configure('p1', settings, source.room.lobbyRevision)).toBe(true);
    const sourceClock = beginRound(source.room);
    const matchId = source.room.roundId!;
    guest.connection.close();
    source.advance(2000);
    source.room.setPing('p1', 10);
    const checkpoint = JSON.parse(JSON.stringify(source.registry.freezeForHandoff())) as RoomRegistryCheckpoint;
    expect(checkpoint.rooms[0]?.round?.away).toMatchObject([{ memberId: 'p2', remainingMs: PLAYER_ABSENCE_MS - 2000 }]);
    expect(sourceClock.running).toBe(false);

    const restoredClock = manualClock();
    const target = new RoomRegistry({
      shardId: 0, randomInt: () => 5, token: () => 'target-token', now: source.getNow,
      createClock: () => restoredClock,
    });
    target.restoreFromHandoff(checkpoint);
    const room = target.get(source.room.code)!;
    const member = room.memberByToken(host.member().resumeToken)!;
    expect(room.resume(member, () => {}, false, member.protocolVersion, {
      resumeToken: member.resumeToken, resumeMatchId: matchId, resumeGeneration: 0,
    }, null)).toBe(true);
    target.resumeAfterHandoff();

    const remaining = PLAYER_ABSENCE_MS - 2000;
    source.advance(remaining - 1);
    room.checkDeadlines();
    expect(room.state().players.find((player) => player.id === 'p2')?.substituteBot).toBeUndefined();
    source.advance(1);
    room.checkDeadlines();
    expect(room.state().players.find((player) => player.id === 'p2')).toMatchObject({
      connected: false, substituteBot: { difficulty: 'normal' }, botAssisted: true,
    });
    expect(room.leaderboardEligibility).toEqual({ state: 'unranked', reason: 'substitute' });
    target.retireAfterHandoff();
    source.registry.retireAfterHandoff();
  });

  it('rejects a seat whose rejoin window expired before the handoff, even before the return barrier', () => {
    const source = roomHarness();
    const host = source.open('Anon-10004');
    const guest = source.open('Anon-10008');
    expect(source.room.configure('p1', settings, source.room.lobbyRevision)).toBe(true);
    beginRound(source.room);
    const matchId = source.room.roundId!;
    const token = guest.member().resumeToken;
    guest.connection.close();
    source.advance(600_000);
    source.room.setPing('p1', 10);
    const checkpoint = JSON.parse(JSON.stringify(source.registry.freezeForHandoff())) as RoomRegistryCheckpoint;

    const target = new RoomRegistry({
      shardId: 0, randomInt: () => 5, token: () => 'target-token', now: source.getNow, createClock: () => manualClock(),
    });
    target.restoreFromHandoff(checkpoint);
    const room = target.get(source.room.code)!;
    const proof = { resumeToken: token, resumeMatchId: matchId, resumeGeneration: 0 };
    expect(room.resumeStatus(proof, null)).toBe(false);
    const member = room.memberByToken(token)!;
    expect(room.resume(member, () => {}, false, member.protocolVersion, proof, null)).toBe(false);
    const hostMember = room.memberByToken(host.member().resumeToken)!;
    expect(room.resume(hostMember, () => {}, false, hostMember.protocolVersion, {
      resumeToken: hostMember.resumeToken, resumeMatchId: matchId, resumeGeneration: 0,
    }, null)).toBe(true);
    target.retireAfterHandoff();
    source.registry.retireAfterHandoff();
  });

  it.each([599_999, 600_000, 600_001].flatMap((elapsed) =>
    [false, true].map((rejoin) => ({ elapsed, rejoin })),
  ))('limits recovery to ten minutes after disconnect ($elapsed ms, rejoin=$rejoin)', ({ elapsed, rejoin }) => {
    const { room, registry, open, connect, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const member = guest.member();
    room.configure(host.member().id, settings, room.lobbyRevision);
    const clock = beginRound(room);
    const matchId = room.roundId!;
    advance(11 * 60_000);
    room.setPing(host.member().id, 10);
    room.setPing(member.id, 10);
    guest.connection.close();
    advance(elapsed);
    room.setPing(host.member().id, 10);

    const recovery = connect();
    recovery.send({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008',
      resumeToken: member.resumeToken,
      ...(rejoin ? { rejoin: true, resumeMatchId: matchId, resumeGeneration: 0, role: 'player' as const } : {}),
    });

    if (elapsed < 600_000) {
      expect(recovery.last('error')).toBeUndefined();
      expect(recovery.member()).toBe(member);
      expect(recovery.last('started')?.config.matchId).toBe(matchId);
      expect(member.connected).toBe(true);
    } else {
      expect(recovery.last('error')?.code).toBe('resumeUnavailable');
      expect(recovery.last('joined')).toBeUndefined();
      expect(recovery.last('started')).toBeUndefined();
      expect(recovery.connection.joined).toBe(false);
      expect(member.connected).toBe(false);
      expect(member.send).toBeNull();
      expect(member.resumeGeneration ?? 0).toBe(0);
      expect(room.memberByToken(member.resumeToken)).toBe(member);
      expect(room.resume(member, vi.fn(), rejoin)).toBe(false);
    }
    expect(registry.get(room.code)).toBe(room);
    expect(room.phase).toBe('playing');
    expect(room.roundId).toBe(matchId);
    expect(clock.running).toBe(true);
    clock.tick(3);
    expect(room.matchSnapshot!.tick).toBe(3);
  });

  it.each([false, true])('does not extend recovery through duplicate disconnects or failed retries (finished=%s)', (finished) => {
    const { room, open, connect, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const member = guest.member();
    beginRound(room);
    const request = {
      type: 'join' as const, protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
      nickname: 'Anon-10008', resumeToken: member.resumeToken, resumeMatchId: room.roundId!,
      resumeGeneration: 0, rejoin: true,
    };
    guest.send({ type: 'leave' });
    expect(member.connected).toBe(false);
    advance(300_000);
    room.setPing(host.member().id, 10);
    room.disconnect(member.id);
    guest.connection.close();
    const wrongRound = connect();
    wrongRound.send({ ...request, resumeMatchId: 'another-round' });
    expect(wrongRound.last('error')?.code).toBe('resumeUnavailable');
    if (finished) finishThroughPort(room);

    advance(300_000);
    room.setPing(host.member().id, 10);
    const expired = connect();
    expired.send(request);
    expect(expired.last('error')?.code).toBe('resumeUnavailable');
    expect(expired.last('joined')).toBeUndefined();
    advance(1);
    expect(room.resume(member, vi.fn(), true)).toBe(false);
    expect(member.connected).toBe(false);
  });

  it('clears the deadline on return and gives a later disconnect its own recovery window', () => {
    const { room, open, advance } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const member = guest.member();
    beginRound(room);
    guest.connection.close();
    advance(599_999);
    room.setPing(host.member().id, 10);
    const returned = open('Anon-10008', member.resumeToken);
    expect(returned.member()).toBe(member);

    advance(600_000);
    room.setPing(host.member().id, 10);
    room.setPing(member.id, 10);
    const replacement = open('Anon-10008', member.resumeToken);
    expect(replacement.member()).toBe(member);
    returned.connection.close();
    expect(member.connected).toBe(true);
    replacement.connection.close();
    advance(599_999);
    room.setPing(host.member().id, 10);
    expect(open('Anon-10008', member.resumeToken).member()).toBe(member);
  });

  it('removes an active multiplayer room immediately after its last human leaves', () => {
    const { room, registry, open, connect } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const token = guest.member().resumeToken;
    const clock = beginRound(room);
    host.connection.close();
    expect(registry.get(room.code)).toBe(room);
    guest.connection.close();
    expect(registry.get(room.code)).toBeUndefined();
    expect(clock.running).toBe(false);
    const recovery = connect();
    recovery.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10008', resumeToken: token });
    expect(recovery.last('error')?.code).toBe('roomNotFound');
  });

  it('strictly recovers the original round and fences automatic retries from a replaced tab', () => {
    const { room, open, connect } = roomHarness();
    open('Anon-10004');
    const guest = open('Anon-10008');
    const member = guest.member();
    beginRound(room);
    const resume = {
      type: 'join' as const, protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
      nickname: 'A different name', resumeToken: member.resumeToken, resumeGeneration: 0,
      resumeMatchId: room.roundId!, role: 'player' as const,
    };
    const replacement = connect();
    replacement.send({ ...resume, rejoin: true });
    expect(replacement.member()).toBe(member);
    expect(replacement.last('joined')).toMatchObject({ playerId: 'p2', resumeGeneration: 1 });
    expect(member.name).toBe('Anon-10008');
    expect(guest.last('error')?.code).toBe('membershipReplaced');
    guest.connection.close();
    expect(member.connected).toBe(true);
    const stale = connect();
    stale.send(resume);
    expect(stale.last('error')?.code).toBe('membershipReplaced');
    expect(stale.last('joined')).toBeUndefined();
    for (const invalid of [{ resumeToken: 'not-retained' }, { resumeMatchId: 'another-round' }]) {
      const rejected = connect();
      rejected.send({ ...resume, ...invalid, rejoin: true });
      expect(rejected.last('error')?.code).toBe('resumeUnavailable');
      expect(rejected.last('joined')).toBeUndefined();
    }
    const recoveredAfterLostAck = connect();
    recoveredAfterLostAck.send({ ...resume, rejoin: true });
    expect(recoveredAfterLostAck.last('joined')?.resumeGeneration).toBe(2);
    expect(recoveredAfterLostAck.member()).toBe(member);
    expect(JSON.stringify(room.state())).not.toMatch(/resumeToken|resumeGeneration/);
  });

  it('replaces the final connected human before an old sender can synchronously close itself', () => {
    const { room, registry, open, connect } = roomHarness();
    const previous = connect((message) => {
      if (message.type === 'error' && message.code === 'membershipReplaced') previous.connection.close();
    });
    previous.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004' });
    const peer = open('Anon-10046');
    const member = previous.member();
    const clock = beginRound(room);
    const matchId = room.roundId!;
    peer.connection.close();
    const next = connect();
    next.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10004',
      resumeToken: member.resumeToken, resumeMatchId: matchId, resumeGeneration: 0, rejoin: true });
    expect(registry.get(room.code)).toBe(room);
    expect(next.connection.joined).toBe(true);
    expect(next.member()).toBe(member);
    expect(previous.connection.joined).toBe(false);
    expect(member.connected).toBe(true);
    expect(clock.running).toBe(true);
    expect(room.enqueue(member.id, ['hardDrop'], matchId)).toBe(true);
  });

  it('releases disconnected seats, transfers host, and compacts actual human/CPU seats on the next start', () => {
    const { room, open } = roomHarness();
    const oldHost = open('Anon-10047');
    const guest = open('Anon-10008');
    const oldToken = oldHost.member().resumeToken;
    const guestMember = guest.member();
    oldHost.send({ type: 'addBot', difficulty: 'hard', lobbyRevision: room.lobbyRevision });
    beginRound(room);
    const firstId = room.roundId!;
    oldHost.connection.close();
    expect(guest.member().host).toBe(true);
    expect(room.playerCount).toBe(3);
    finishThroughPort(room);
    guest.send({ type: 'returnToLobby', matchId: firstId });
    expect(room.memberByToken(oldToken)).toBeUndefined();
    expect(room.playerCount).toBe(2);
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    expect(guest.member()).toBe(guestMember);
    expect(guest.last('joined')).toMatchObject({ protocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1' });
    expect(room.matchConfig?.boards.flatMap((board) => board.players)).toMatchObject([
      { id: 'p1', seat: 0, name: 'Anon-10008' }, { id: 'p2', seat: 1, bot: { difficulty: 'hard' } },
    ]);
    const stranger = open('Anon-10048', oldToken);
    expect(stranger.member().spectator).toBe(true);
    expect(stranger.member()).not.toBe(guestMember);
    oldHost.connection.close();
    expect(guest.member().connected).toBe(true);
    guest.send({ type: 'input', matchId: room.roundId!, actions: ['moveLeft'] });
    expect(guest.last('error')).toBeUndefined();
  });

  it('does not create a missing-player board after a non-host leaves the lobby', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const leaving = open('Anon-10045');
    const remaining = open('Anon-10049');
    leaving.connection.close();
    beginRound(room);
    expect(room.matchConfig?.boards.flatMap((board) => board.players)).toMatchObject([
      { id: 'p1', name: 'Anon-10004', seat: 0 }, { id: 'p2', name: 'Anon-10049', seat: 1 },
    ]);
    expect(remaining.last('joined')?.playerId).toBe('p2');
    const spy = vi.spyOn(room, 'enqueue');
    remaining.send({ type: 'input', matchId: room.roundId!, actions: ['moveRight'] });
    expect(spy).toHaveBeenCalledExactlyOnceWith('p2', ['moveRight'], room.roundId, undefined);
    leaving.connection.close();
    expect(host.member().connected).toBe(true);
    expect(remaining.member().connected).toBe(true);
  });

  it('lets a connected watcher recover a party when every human pilot has disconnected', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const watcher = open('Anon-10022');
    watcher.send({ type: 'spectate', playerId: watcher.member().id, spectator: true, lobbyRevision: room.lobbyRevision });
    beginRound(room);
    host.connection.close();
    expect(watcher.member().host).toBe(true);
    finishThroughPort(room);
    watcher.send({ type: 'returnToLobby', matchId: room.roundId! });
    expect(room.phase).toBe('lobby');
    watcher.send({
      type: 'spectate', playerId: watcher.member().id, spectator: false, lobbyRevision: room.lobbyRevision,
    });
    expect(watcher.member().spectator).toBe(false);
    expect(room.canStart(watcher.member().id, room.lobbyRevision)).toBe(false);
    room.join('New watcher', () => {}, true);
    beginRound(room);
    expect(room.matchConfig?.boards[0]?.players[0]?.name).toBe('Anon-10022');
  });

  it('resumes both playing and finished rounds with config and latest frame immediately', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    const guest = open('Anon-10008');
    const token = guest.member().resumeToken;
    const clock = beginRound(room);
    clock.tick(5);
    guest.connection.close();
    const playing = open('Anon-10008', token);
    expect(playing.received.map((message) => message.type)).toEqual(['joined', 'started', 'snapshot', 'room']);
    expect(playing.last('snapshot')?.snapshot.tick).toBe(5);
    expect(playing.last('started')?.config.seed).toBe(0);
    guest.connection.close();
    expect(playing.member().connected).toBe(true);
    finishThroughPort(room);
    playing.connection.close();
    const results = open('Anon-10008', token);
    expect(results.received.map((message) => message.type)).toEqual(['joined', 'started', 'snapshot', 'ended', 'room']);
    expect(results.last('snapshot')?.snapshot.finished).toBe(true);
    expect(results.last('ended')?.matchId).toBe(room.roundId);
    expect(clock.running).toBe(false);
    expect(host.member().host).toBe(true);
  });

  it('replays score acknowledgement privately when its retained owner reconnects to results', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004', undefined, 'owner-device');
    room.join('Observer', () => {}, true);
    const token = host.member().resumeToken;
    beginRound(room);
    const { round } = finishThroughPort(room);
    host.connection.close();
    round.sendScoreStatus({ state: 'result', result: { accepted: true, rank: 1 } });
    const resumed = open('Anon-10004', token);
    expect(resumed.last('scoreStatus')).toMatchObject({ matchId: round.config.matchId, status: { state: 'result' } });
    const late = open('Anon-10022');
    expect(late.last('scoreStatus')).toBeUndefined();
  });

  it('keeps pending score delivery bound to the completed round identity', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004', undefined, 'owner-device');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    const first = finishThroughPort(room).round;
    first.sendScoreStatus({ state: 'submitting', attempt: 1 });
    expect(host.last('scoreStatus')?.matchId).toBe(first.config.matchId);

    host.send({ type: 'returnToLobby', matchId: first.config.matchId });
    beginRound(room);
    const secondId = room.roundId!;
    const scoreCount = host.received.filter((message) => message.type === 'scoreStatus').length;
    first.sendScoreStatus({ state: 'result', result: { accepted: true, rank: 1 }, attempt: 1 });
    expect(host.received.filter((message) => message.type === 'scoreStatus')).toHaveLength(scoreCount);
    expect(room.roundId).toBe(secondId);
  });

  it.each(['returnToLobby', 'input'] as const)('rejects a missing match ID for %s', (type) => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    finishThroughPort(room);
    const before = room.state();
    host.connection.handle({ type, actions: ['hardDrop'] });
    expect(host.last('error')?.code).toBe('badRequest');
    expect(room.state()).toEqual(before);
  });

  it('disposes idle results and rejects old memberships and ports afterwards', () => {
    const { room, registry, open, advance } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    const member = host.member();
    const clock = beginRound(room);
    const { snapshot, port } = finishThroughPort(room);
    advance(ROOM_IDLE_MS + 1);
    expect(registry.sweep()).toBe(1);
    expect(registry.get(room.code)).toBeUndefined();
    expect(room.memberByToken(member.resumeToken)).toBeUndefined();
    expect(room.matchConfig).toBeNull();
    expect(room.matchSnapshot).toBeNull();
    expect(clock.running).toBe(false);
    host.received.length = 0;
    port.post({ type: 'snapshot', snapshot, events: [] });
    room.catchUp(member);
    expect(host.received).toEqual([]);
    host.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    expect(host.last('error')?.code).toBe('badRequest');
  });

  it('retains a dropped active party for resuming, but eventually disposes its clock', () => {
    const { room, registry, open, advance } = roomHarness();
    const host = open('Anon-10004');
    const watcher = room.join('Anon-10022', () => {}, true);
    const clock = beginRound(room);
    room.remove(watcher.id);
    host.connection.close();
    expect(registry.sweep()).toBe(0);
    advance(ROOM_IDLE_MS + 1);
    expect(registry.sweep()).toBe(1);
    expect(clock.running).toBe(false);
    clock.staleTick();
    expect(room.matchSnapshot).toBeNull();
  });

  it('rejects client-authored end or completion frames in every phase', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    const before = room.state();
    for (const type of ['ended', 'snapshot']) {
      host.connection.handle({ type, matchId: room.roundId, snapshot: { finished: true } });
      expect(host.last('error')?.code).toBe('badRequest');
      expect(room.state()).toEqual(before);
    }
  });

  it('does not let result-phase setup commands reuse even the current lobby revision', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('Anon-10022', () => {}, true);
    beginRound(room);
    finishThroughPort(room);
    const messages: ClientMessage[] = [
      { type: 'start', lobbyRevision: room.lobbyRevision },
      { type: 'ready', ready: true, lobbyRevision: room.lobbyRevision },
      { type: 'configure', settings, lobbyRevision: room.lobbyRevision },
    ];
    for (const message of messages) {
      host.send(message);
      expect(host.last('error')?.code).toBe('roomStarted');
      expect(room.phase).toBe('results');
    }
    const callbacks = vi.fn();
    new BroadcastPort(room, room.roundId!, callbacks).post({
      type: 'snapshot', snapshot: room.matchSnapshot!, events: [],
    });
    expect(callbacks).not.toHaveBeenCalled();
  });
});

describe('verified and guest gamer tags', () => {
  const account = { clientId: googleOwnerId('tag-owner'), accountSessionId: 'tag-session-123456', leaderboardName: 'AlexM' };

  it('marks only signed-in members as verified', () => {
    const room = new Room({ code: 'ABCDEF', randomInt: () => 0, token: () => 'test-token', now: () => 1000 });
    const owner = room.join('AlexM', () => {}, false, account);
    const guest = room.join('GuestTag', () => {}, false, { clientId: 'guest-device' });
    const cpu = room.addBot(owner.id, { difficulty: 'normal' }, room.lobbyRevision);
    const players = room.state().players;
    expect(players.find((player) => player.id === owner.id)?.verified).toBe(true);
    expect(players.find((player) => player.id === guest.id)).not.toHaveProperty('verified');
    expect(cpu).toBe(true);
    expect(players.some((player) => player.bot)).toBe(true);
    expect(players.filter((player) => player.bot).every((player) => !('verified' in player))).toBe(true);
    room.dispose();
  });

  it('never renames a signed-in tag because a guest uses it, but keeps guests apart', () => {
    const room = new Room({ code: 'ABCDEF', randomInt: () => 0, token: () => 'test-token', now: () => 1000 });
    room.join('AlexM', () => {}, false, { clientId: 'guest-one' });
    room.join('AlexM', () => {}, false, { clientId: 'guest-two' });
    room.join('AlexM', () => {}, false, account);
    expect(room.state().players.map((player) => [player.name, player.verified ?? false])).toEqual([
      ['AlexM', false], ['AlexM 2', false], ['AlexM', true],
    ]);
    room.dispose();
  });
});
