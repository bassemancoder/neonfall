import { containsProfanity } from './nameModeration';
import { MAX_NICKNAME_LENGTH } from './protocol';

/** No O/0 or I/1, because codes get read aloud and typed from memory. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** First character names the shard that owns the room; the rest are random. */
export const ROOM_CODE_LENGTH = 6;
export const MAX_SHARDS = ROOM_CODE_ALPHABET.length;

export function isRoomCode(value: string): boolean {
  if (value.length !== ROOM_CODE_LENGTH) return false;
  for (const character of value) {
    if (!ROOM_CODE_ALPHABET.includes(character)) return false;
  }
  return true;
}

/**
 * Which shard owns this room. Routing is a pure function of the code, so no directory
 * lookup or shared state is needed to find the process running a match.
 */
export function shardOf(code: string): number {
  if (!isRoomCode(code)) return -1;
  return ROOM_CODE_ALPHABET.indexOf(code[0] as string);
}

export function shardPrefix(shardId: number): string {
  return ROOM_CODE_ALPHABET[shardId % MAX_SHARDS] as string;
}

/** Accepts what a player is likely to type: lowercase, spaces, or a pasted code. */
export function normalizeRoomCode(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function createRoomCode(randomInt: (bound: number) => number, shardId: number): string {
  let code = shardPrefix(shardId);
  for (let i = 1; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

/** Strips control characters so a name cannot break the lobby layout or smuggle markup. */
export function sanitizeNickname(value: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = value.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  return capNickname(stripped, MAX_NICKNAME_LENGTH);
}

function capNickname(value: string, length: number): string {
  return value.slice(0, length).replace(/[\ud800-\udbff]$/u, '');
}

export function isValidNickname(value: string): boolean {
  const nickname = sanitizeNickname(value);
  const normalized = nickname.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return normalized.trim().length > 0 && !containsProfanity(normalized);
}

/** Keeps every name in a room distinct, so the scoreboard is readable. */
export function uniqueNickname(desired: string, taken: readonly string[]): string {
  const base = sanitizeNickname(desired) || 'Player';
  if (!taken.includes(base)) return base;

  for (let suffix = 2; suffix < 100; suffix++) {
    const ending = ` ${suffix}`;
    const candidate = `${capNickname(base, MAX_NICKNAME_LENGTH - ending.length)}${ending}`;
    if (!isValidNickname(candidate)) return uniqueNickname('Player', taken);
    if (!taken.includes(candidate)) return candidate;
  }
  return base;
}
