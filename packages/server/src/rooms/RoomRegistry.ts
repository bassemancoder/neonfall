import {
  isRoomCode, MAX_ROOMS_PER_SHARD, ROOM_CODE_ALPHABET, shardOf, shardPrefix,
  type PublicRoomSummary, type RoomVisibility,
} from '@neonfall/core/net';
import { Room, type RoomCheckpoint, type RoomPartyPolicy, type RoomTournamentPolicy } from './Room';
import { restoreRoomRuntime } from '../net/startMatch';
import type { Clock } from '@neonfall/core/host';
import type { CompletedRoomRound } from './RoomRound';
import type { AccountPrincipal } from '../auth/session';
import { log } from '../log';
import { traffic } from '../traffic';

export interface RegistryDeps {
  /** Which shard this process is. Every code it mints carries this id. */
  shardId: number;
  randomInt: (bound: number) => number;
  token: () => string;
  now: () => number;
  /** Restricts the second code character to a disjoint namespace for parallel instances. */
  roomNamespace?: string;
  createClock?: () => Clock;
  runtimeAllowed?: () => boolean;
  /** Used only for restored hosted rounds; keep the same frozen score-delivery owner callback. */
  onMatchFinished?: (round: CompletedRoomRound) => void;
}

export interface RoomRegistryCheckpoint {
  version: 1;
  shardId: number;
  roomNamespace: string | null;
  rooms: RoomCheckpoint[];
}

export interface RoomResumeStatusProof {
  code: string;
  resumeToken: string;
  resumeMatchId?: string;
  resumeGeneration?: number;
  rejoin?: boolean;
  accountSessionId?: string;
}

/** Rooms with no activity for this long are reclaimed, including abandoned matches. */
export const ROOM_IDLE_MS = 15 * 60 * 1000;
export const ROOM_FIRST_JOIN_GRACE_MS = 30_000;

const ROOM_ADJECTIVES = [
  'Solar', 'Neon', 'Lunar', 'Cosmic', 'Electric', 'Turbo', 'Velvet', 'Quantum',
  'Cobalt', 'Prismatic', 'Stellar', 'Nova', 'Pixel', 'Crimson', 'Sonic', 'Golden',
];
const ROOM_NOUNS = [
  'Arcade', 'Orbit', 'Skyline', 'Circuit', 'Cascade', 'Outpost', 'Reactor', 'Horizon',
  'Voyage', 'Nebula', 'Summit', 'Station', 'Comet', 'Vector', 'Mirage', 'Pulse',
];

export class RoomRegistry {
  private readonly rooms = new Map<string, Room>();
  private readonly reserved = new Set<string>();
  private readonly beforeFreeze: Array<() => void> = [];
  private readonly deps: RegistryDeps;
  private frozen = false;
  private retired = false;

  constructor(deps: RegistryDeps) {
    this.deps = deps;
  }

  get shardId(): number {
    return this.deps.shardId;
  }

  get size(): number {
    return this.rooms.size;
  }

  get maintenance(): boolean {
    return !this.runtimeAllowed || this.frozen || this.retired;
  }

  get runtimeAllowed(): boolean {
    return this.deps.runtimeAllowed?.() ?? true;
  }

  get isFull(): boolean {
    return this.size >= MAX_ROOMS_PER_SHARD;
  }

  load() {
    const load = {
      rooms: this.size, playing: 0, humans: 0, spectators: 0,
      bots: { easy: 0, normal: 0, hard: 0, ace: 0 },
      /** Connected people in any room and phase, lobbies included. */
      online: 0,
    };
    for (const room of this.rooms.values()) {
      const state = room.state();
      for (const player of state.players) if (!player.bot && player.connected) load.online++;
      if (state.phase !== 'playing') continue;
      load.playing++;
      for (const player of state.players) {
        if (player.bot ?? player.substituteBot) load.bots[(player.bot ?? player.substituteBot)!.difficulty]++;
        else if (player.connected) {
          if (player.spectator) load.spectators++;
          else load.humans++;
        }
      }
    }
    return load;
  }

  create(visibility: RoomVisibility = 'private', playerLimit?: number): Room {
    if (this.maintenance) throw new Error('This shard is in maintenance mode.');
    if (this.isFull) throw new Error('This shard has reached its room limit.');
    const code = this.allocateCode();

    const room = new Room({
      ...this.deps, code, visibility,
      ...(playerLimit === undefined ? {} : { playerLimit }),
      maintenance: () => this.maintenance,
      onClosed: (reason) => this.closed(code, reason),
      ...(visibility === 'public' ? { name: this.publicName(code) } : {}),
    });
    this.rooms.set(code, room);
    traffic.add('room created');
    log.info('roomCreated', { code, visibility });
    return room;
  }

  /** A private room owned by the tournament coordinator, which alone decides when it closes. */
  createTournamentRoom(tournament: RoomTournamentPolicy, onClosed?: () => void): Room {
    if (this.maintenance) throw new Error('This shard is in maintenance mode.');
    if (this.isFull) throw new Error('This shard has reached its room limit.');
    const code = this.allocateCode();
    const room = new Room({
      ...this.deps, code, visibility: 'private', tournament,
      maintenance: () => this.maintenance,
      onClosed: (reason) => {
        this.closed(code, reason);
        onClosed?.();
      },
    });
    this.rooms.set(code, room);
    traffic.add('room created');
    log.info('roomCreated', { code, visibility: 'private', tournament: tournament.matchId });
    return room;
  }

  /** A private game room owned by a party, which alone decides when it closes. */
  createPartyRoom(party: RoomPartyPolicy, onClosed?: () => void): Room {
    if (this.maintenance) throw new Error('This shard is in maintenance mode.');
    if (this.isFull) throw new Error('This shard has reached its room limit.');
    const code = this.allocateCode();
    const room = new Room({
      ...this.deps, code, visibility: 'private', party,
      maintenance: () => this.maintenance,
      onClosed: (reason) => {
        this.closed(code, reason);
        onClosed?.();
      },
    });
    this.rooms.set(code, room);
    traffic.add('room created');
    log.info('roomCreated', { code, visibility: 'private', party: party.partyCode });
    return room;
  }

  /** A code for something other than a room (a party), drawn from the same space so the two never collide. */
  reserveCode(): string {
    if (this.maintenance) throw new Error('This shard is in maintenance mode.');
    const code = this.allocateCode();
    this.reserved.add(code);
    return code;
  }

  releaseCode(code: string): void {
    this.reserved.delete(code);
  }

  /** Runs before a handover freezes the rooms; parties close their games here (prototype). */
  onBeforeFreeze(listener: () => void): void {
    this.beforeFreeze.push(listener);
  }

  private closed(code: string, reason: string): void {
    traffic.add(`room closed ${reason}`);
    log.info('roomClosed', { code, reason });
    this.delete(code);
  }

  private allocateCode(): string {
    const namespace = this.deps.roomNamespace;
    const choices = namespace === undefined ? ROOM_CODE_ALPHABET : namespace;
    if (choices.length === 0 || [...choices].some((character, index) =>
      !ROOM_CODE_ALPHABET.includes(character) || choices.indexOf(character) !== index)) {
      throw new Error('Invalid room-code namespace.');
    }
    for (let attempt = 0; attempt < 128; attempt++) {
      let code = shardPrefix(this.deps.shardId);
      code += choices[this.deps.randomInt(choices.length)];
      for (let index = 2; index < 6; index++) code += ROOM_CODE_ALPHABET[this.deps.randomInt(ROOM_CODE_ALPHABET.length)];
      if (!this.rooms.has(code) && !this.reserved.has(code)) return code;
    }
    throw new Error('Could not allocate a unique room code.');
  }

  freezeForHandoff(): RoomRegistryCheckpoint {
    if (this.maintenance) throw new Error('Registry is already in maintenance mode.');
    for (const listener of this.beforeFreeze) {
      try { listener(); } catch (error) { log.warn('beforeFreezeFailed', { message: String(error) }); }
    }
    this.frozen = true;
    const frozen: Room[] = [];
    try {
      const rooms = [...this.rooms.values()].map((room) => {
        frozen.push(room);
        return room.freezeForHandoff();
      });
      return {
        version: 1,
        shardId: this.deps.shardId,
        roomNamespace: this.deps.roomNamespace ?? null,
        rooms,
      };
    } catch (error) {
      this.frozen = false;
      for (const room of frozen) room.resumeAfterHandoff();
      throw error;
    }
  }

  restoreFromHandoff(checkpoint: RoomRegistryCheckpoint): void {
    if (this.rooms.size !== 0 || this.frozen || this.retired) throw new Error('Restore requires an empty active registry.');
    if (!checkpoint || typeof checkpoint !== 'object' || checkpoint.version !== 1 || checkpoint.shardId !== this.deps.shardId ||
      checkpoint.roomNamespace !== (this.deps.roomNamespace ?? null) || !Array.isArray(checkpoint.rooms) ||
      checkpoint.rooms.length > MAX_ROOMS_PER_SHARD || checkpoint.rooms.some((room) => !room || !isRoomCode(room.code) ||
        shardOf(room.code) !== this.deps.shardId ||
        (this.deps.roomNamespace !== undefined && !this.deps.roomNamespace.includes(room.code[1] as string))) ||
      new Set(checkpoint.rooms.map((room) => room.code)).size !== checkpoint.rooms.length) {
      throw new Error('Invalid registry checkpoint.');
    }
    this.frozen = true;
    const restored: Room[] = [];
    try {
      for (const saved of checkpoint.rooms) {
        const room = Room.restore(saved, {
          ...this.deps,
          code: saved.code,
          visibility: saved.visibility,
          ...(saved.name === null ? {} : { name: saved.name }),
          maintenance: () => this.maintenance,
          onClosed: (reason) => this.closed(saved.code, reason),
        });
        this.rooms.set(saved.code, room);
        restored.push(room);
        restoreRoomRuntime(room, saved, this.deps.createClock?.(), this.deps.onMatchFinished);
      }
    } catch (error) {
      for (const room of restored) room.dispose();
      this.rooms.clear();
      this.frozen = false;
      throw error;
    }
    log.info('roomsRestored', { rooms: restored.length });
  }

  resumeAfterHandoff(): void {
    if (!this.frozen || this.retired) return;
    this.frozen = false;
    for (const room of this.rooms.values()) room.resumeAfterHandoff();
  }

  retireAfterHandoff(): void {
    if (this.retired) return;
    this.frozen = true;
    this.retired = true;
    for (const room of this.rooms.values()) room.retireAfterHandoff();
    this.rooms.clear();
  }

  private publicName(code: string): string {
    const hash = Array.from(code).reduce((value, character) => (value * 31 + character.charCodeAt(0)) >>> 0, 0);
    const base = `${ROOM_ADJECTIVES[hash % ROOM_ADJECTIVES.length]} ${ROOM_NOUNS[Math.floor(hash / ROOM_ADJECTIVES.length) % ROOM_NOUNS.length]}`;
    const taken = new Set(Array.from(this.rooms.values(), (room) => room.name));
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) name = `${base} ${suffix}`;
    return name;
  }

  get(code: string): Room | undefined {
    return this.rooms.get(code);
  }

  /** Read-only recovery probe shared by management HTTP and the socket admission path. */
  resumeStatus(proof: RoomResumeStatusProof, principal?: AccountPrincipal): boolean {
    if (!proof || typeof proof.code !== 'string' || !isRoomCode(proof.code) || shardOf(proof.code) !== this.deps.shardId ||
      typeof proof.resumeToken !== 'string' || proof.resumeToken.length === 0 || proof.resumeToken.length > 256 ||
      (proof.resumeMatchId !== undefined && (typeof proof.resumeMatchId !== 'string' || proof.resumeMatchId.length > 128)) ||
      (proof.resumeGeneration !== undefined && (!Number.isSafeInteger(proof.resumeGeneration) || proof.resumeGeneration < 0)) ||
      (proof.rejoin !== undefined && typeof proof.rejoin !== 'boolean') ||
      (proof.resumeMatchId !== undefined && proof.resumeGeneration === undefined) ||
      (proof.rejoin === true && (proof.resumeMatchId === undefined || proof.resumeGeneration === undefined)) ||
      (proof.accountSessionId !== undefined && principal?.sessionId !== proof.accountSessionId)) return false;
    const room = this.rooms.get(proof.code);
    if (!room || this.maintenance) return false;
    return room.resumeStatus({
      resumeToken: proof.resumeToken,
      ...(proof.resumeMatchId === undefined ? {} : { resumeMatchId: proof.resumeMatchId }),
      ...(proof.resumeGeneration === undefined ? {} : { resumeGeneration: proof.resumeGeneration }),
      ...(proof.rejoin === undefined ? {} : { rejoin: proof.rejoin }),
    }, principal ?? null);
  }

  publicRooms(protocolVersion = Infinity): PublicRoomSummary[] {
    const cutoff = this.deps.now() - ROOM_IDLE_MS;
    const summaries: PublicRoomSummary[] = [];
    for (const room of this.rooms.values()) {
      if (room.lastActivityAt < cutoff) continue;
      if (protocolVersion < room.minimumProtocolVersion) continue;
      const summary = room.publicSummary();
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  delete(code: string): void {
    if (this.maintenance) return;
    this.rooms.get(code)?.dispose();
    this.rooms.delete(code);
  }

  /** Drops rooms that emptied out or went quiet, so memory does not grow without bound. */
  sweep(): number {
    if (this.maintenance) return 0;
    const now = this.deps.now();
    const cutoff = now - ROOM_IDLE_MS;
    const firstJoinCutoff = now - ROOM_FIRST_JOIN_GRACE_MS;
    let removed = 0;

    for (const [code, room] of this.rooms) {
      if (room.isManaged) continue;
      const emptyExpired = room.isEmpty && (!room.awaitingFirstJoin || room.lastActivityAt <= firstJoinCutoff);
      if (emptyExpired || room.lastActivityAt < cutoff) {
        const reason = emptyExpired ? 'empty' : 'idle';
        traffic.add(`room closed ${reason}`);
        log.info('roomClosed', { code, reason });
        this.delete(code);
        removed++;
      }
    }
    return removed;
  }
}
