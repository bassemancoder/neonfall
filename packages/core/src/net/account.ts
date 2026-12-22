import { isValidNickname } from './roomCode';
import { validateAccountSession } from '@neonfall/contract/validators';

export const ACCOUNT_OWNER_PREFIX = 'acct:';
export const ACCOUNT_SESSION_HEADER = 'X-Neonfall-Session';
export const MAX_ACCOUNT_MARKER_LENGTH = 64;
export const MIN_GAMER_TAG_LENGTH = 5;
export const MAX_GAMER_TAG_LENGTH = 10;
/** How long a new account's sign-in waits for its gamer tag once Google has answered. */
export const GAMER_TAG_CHOICE_MS = 600_000;

const GAMER_TAG_PATTERN = /^[A-Za-z0-9_-]{5,10}$/;
const RESERVED_GAMER_TAGS = new Set(['player', 'guest', 'moderator', 'support', 'system', 'official', 'admin']);

export type GamerTagProblem = 'length' | 'characters' | 'blocked';

export interface AccountSessionMarker {
  readonly sessionId: string;
  readonly expiresAt: number;
}

export interface AccountSession extends AccountSessionMarker {
  readonly leaderboardName: string;
}

export function isAccountOwnerId(value: unknown): value is string {
  return typeof value === 'string' && /^acct:[A-Za-z0-9_-]{43}$/.test(value);
}

/** The public name of an account: its gamer tag. Only the format is checked; moderation runs once, at claim. */
export function isAccountName(value: unknown): value is string {
  return typeof value === 'string' && GAMER_TAG_PATTERN.test(value);
}

/** Tags are unique regardless of case; the display keeps the chosen case. */
export function gamerTagKey(tag: string): string {
  return tag.toLowerCase();
}

export function gamerTagProblem(value: string): GamerTagProblem | null {
  if (value.length < MIN_GAMER_TAG_LENGTH || value.length > MAX_GAMER_TAG_LENGTH) return 'length';
  if (!GAMER_TAG_PATTERN.test(value)) return 'characters';
  const key = gamerTagKey(value);
  if (RESERVED_GAMER_TAGS.has(key) || key.includes('neonfall')) return 'blocked';
  return isValidNickname(value) && isValidNickname(value.replace(/[_-]+/g, ' ')) ? null : 'blocked';
}

export function isValidGamerTag(value: unknown): value is string {
  return typeof value === 'string' && gamerTagProblem(value) === null;
}

/** A guest's self-chosen gamer tag, trimmed, or '' when it breaks the gamer tag rules. */
export function guestGamerTag(value: unknown): string {
  if (typeof value !== 'string') return '';
  const tag = value.trim();
  return isValidGamerTag(tag) ? tag : '';
}

const ANON_GUEST_TAG_PATTERN = /^Anon-\d{5}$/;

/**
 * The only public name a guest may use online from `ANON_GUEST_PROTOCOL` on: a dealt tag such as
 * Anon-04217. A few digit runs read as blocked words, so the shared name check still applies.
 */
export function isAnonGuestTag(value: unknown): value is string {
  return typeof value === 'string' && ANON_GUEST_TAG_PATTERN.test(value) && isValidGamerTag(value);
}

/** A saved guest tag when it is a dealt Anon tag, otherwise ''. */
export function anonGuestTag(value: unknown): string {
  return isAnonGuestTag(value) ? value : '';
}

export function isAccountMarker(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

export function isAccountSessionMarker(value: unknown): value is AccountSessionMarker {
  if (typeof value !== 'object' || value === null) return false;
  const session = value as Record<string, unknown>;
  return (
    isAccountMarker(session.sessionId) &&
    Number.isSafeInteger(session.expiresAt) &&
    (session.expiresAt as number) > 0
  );
}

export function isAccountSession(value: unknown): value is AccountSession {
  return validateAccountSession(value) && isAccountName(value.leaderboardName);
}
