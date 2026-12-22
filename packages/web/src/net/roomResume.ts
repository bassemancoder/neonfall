import { isAccountMarker, isRoomCode } from '@neonfall/core/net';

export const ROOM_RESUME_KEY = 'neonfall.room-resume.v1';
/** Rejoin is offered only this long after the membership was last seen connected or left. */
export const ROOM_RESUME_MAX_AGE_MS = 5 * 60_000;

export interface RoomResumeTicket {
  version: 1;
  code: string;
  matchId: string;
  resumeToken: string;
  generation: number;
  accountSessionId: string | null;
  /** Wall-clock ms when this membership was last connected; not part of its identity. */
  seenAt: number;
}

interface ResumeSnapshot {
  ticket: RoomResumeTicket | null;
  error: string | null;
}

type SaveResult = 'saved' | 'replaced' | 'unavailable';

const unavailable: ResumeSnapshot = { ticket: null, error: 'Saved room information could not be read from this browser.' };
const invalidError = 'Saved room information is invalid. Join a new room.';
let cachedRaw: string | null | undefined;
let stored: RoomResumeTicket | null = null;
let storedInvalid = false;
let snapshot: ResumeSnapshot = { ticket: null, error: null };
const listeners = new Set<() => void>();

function parse(raw: string): RoomResumeTicket | null {
  if (raw.length > 1024) return null;
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const ticket = value as Record<string, unknown>;
  if (ticket.version !== 1 || typeof ticket.code !== 'string' || !isRoomCode(ticket.code) ||
    typeof ticket.matchId !== 'string' || !ticket.matchId || ticket.matchId.length > 128 ||
    typeof ticket.resumeToken !== 'string' || !ticket.resumeToken || ticket.resumeToken.length > 128 ||
    typeof ticket.generation !== 'number' || !Number.isSafeInteger(ticket.generation) || ticket.generation < 0 ||
    (ticket.accountSessionId !== null && !isAccountMarker(ticket.accountSessionId)) ||
    (ticket.seenAt !== undefined && (typeof ticket.seenAt !== 'number' || !Number.isSafeInteger(ticket.seenAt) ||
      ticket.seenAt < 0))) return null;
  // Tickets saved before seenAt existed are treated as long expired rather than invalid.
  return { version: 1, code: ticket.code, matchId: ticket.matchId, resumeToken: ticket.resumeToken,
    generation: ticket.generation, accountSessionId: ticket.accountSessionId, seenAt: ticket.seenAt ?? 0 };
}

/** Reads the stored ticket, fresh or not; false when storage cannot be read. */
function readStorage(): boolean {
  let raw: string | null;
  try { raw = localStorage.getItem(ROOM_RESUME_KEY); } catch { return false; }
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    stored = null;
    try { stored = raw === null ? null : parse(raw); } catch { /* Invalid stored JSON is reported below. */ }
    storedInvalid = raw !== null && !stored;
  }
  return true;
}

function storedTicket(): RoomResumeTicket | null {
  return readStorage() ? stored : null;
}

function expiresIn(ticket: RoomResumeTicket, now: number): number {
  const age = now - ticket.seenAt;
  return age > -ROOM_RESUME_MAX_AGE_MS ? ROOM_RESUME_MAX_AGE_MS - age : 0;
}

export function getRoomResume(now = Date.now()): ResumeSnapshot {
  if (!readStorage()) return unavailable;
  const ticket = stored && expiresIn(stored, now) > 0 ? stored : null;
  const error = storedInvalid ? invalidError : null;
  if (snapshot.ticket !== ticket || snapshot.error !== error) snapshot = { ticket, error };
  return snapshot;
}

function publish(): void {
  cachedRaw = undefined;
  getRoomResume();
  for (const listener of listeners) listener();
}

export function subscribeRoomResume(listener: () => void): () => void {
  let expiry: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (expiry) clearTimeout(expiry);
    const ticket = getRoomResume().ticket;
    expiry = ticket ? setTimeout(notify, expiresIn(ticket, Date.now()) + 1) : null;
  };
  const notify = () => {
    schedule();
    listener();
  };
  listeners.add(notify);
  const onStorage = (event: StorageEvent) => {
    if (event.key === ROOM_RESUME_KEY || event.key === null) publish();
  };
  window.addEventListener('storage', onStorage);
  schedule();
  return () => {
    listeners.delete(notify);
    window.removeEventListener('storage', onStorage);
    if (expiry) clearTimeout(expiry);
  };
}

export function sameRoomResume(first: RoomResumeTicket | null, second: RoomResumeTicket | null): boolean {
  return first === second || !!first && !!second && first.code === second.code &&
    first.matchId === second.matchId && first.resumeToken === second.resumeToken &&
    first.generation === second.generation && first.accountSessionId === second.accountSessionId;
}

async function withResumeLock<Result>(operation: () => Result, unavailableResult: Result): Promise<Result> {
  let acquired = false;
  try {
    if (typeof navigator === 'undefined' || !navigator.locks) return unavailableResult;
    return await navigator.locks.request(ROOM_RESUME_KEY, { signal: AbortSignal.timeout(1000) }, () => {
      acquired = true;
      return operation();
    });
  } catch (error) {
    if (!acquired && error instanceof DOMException &&
      (error.name === 'AbortError' || error.name === 'SecurityError')) return unavailableResult;
    throw error;
  }
}

function isStored(ticket: RoomResumeTicket): boolean {
  const current = storedTicket();
  return sameRoomResume(current, ticket) && current!.seenAt === ticket.seenAt;
}

function writeTicket(ticket: RoomResumeTicket, previous: RoomResumeTicket | null): SaveResult {
  if (!readStorage()) return 'unavailable';
  const current = stored;
  if (isStored(ticket)) return 'saved';
  if (!sameRoomResume(current, ticket) && !sameRoomResume(current, previous)) return 'replaced';
  try { localStorage.setItem(ROOM_RESUME_KEY, JSON.stringify(ticket)); } catch { return 'unavailable'; }
  publish();
  return 'saved';
}

function removeTicket(expected: RoomResumeTicket): boolean {
  if (!sameRoomResume(storedTicket(), expected)) return false;
  try { localStorage.removeItem(ROOM_RESUME_KEY); } catch { return false; }
  publish();
  return true;
}

export function saveRoomResume(ticket: RoomResumeTicket, previous: RoomResumeTicket | null): Promise<SaveResult> {
  return withResumeLock(() => writeTicket(ticket, previous), 'unavailable');
}

export function clearRoomResume(expected: RoomResumeTicket): Promise<boolean> {
  return withResumeLock(() => removeTicket(expected), false);
}

export class RoomResumeLease {
  private ticket = storedTicket();

  save(ticket: RoomResumeTicket): Promise<SaveResult> {
    if (isStored(ticket)) {
      this.ticket = ticket;
      return Promise.resolve('saved');
    }
    return withResumeLock(() => {
      const result = writeTicket(ticket, this.ticket);
      if (result === 'saved') this.ticket = ticket;
      return result;
    }, 'unavailable');
  }

  forget(code: string, resumeToken: string | null): Promise<boolean> {
    return withResumeLock(() => {
      const ticket = this.ticket;
      if (!ticket || ticket.code !== code || ticket.resumeToken !== resumeToken || !removeTicket(ticket)) return false;
      this.ticket = null;
      return true;
    }, false);
  }
}

export function forgetAccountRoom(sessionId: string): void {
  void withResumeLock(() => {
    const ticket = storedTicket();
    return ticket?.accountSessionId === sessionId && removeTicket(ticket);
  }, false);
}
