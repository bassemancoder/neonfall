import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRoomResume, forgetAccountRoom, getRoomResume, ROOM_RESUME_KEY, ROOM_RESUME_MAX_AGE_MS, RoomResumeLease, saveRoomResume, subscribeRoomResume, type RoomResumeTicket } from './roomResume';

const ticket: RoomResumeTicket = { version: 1, code: 'ABCDEF', matchId: 'round-one',
  resumeToken: 'private-test-token', generation: 0, accountSessionId: null, seenAt: Date.now() };

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
  let pending = Promise.resolve();
  vi.stubGlobal('navigator', { locks: {
    request: (_name: string, _options: LockOptions, callback: () => unknown) => {
      const result = pending.then(callback);
      pending = result.then(() => {}, () => {});
      return result;
    },
  } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('private latest-room recovery', () => {
  it('persists a bounded ticket, returns a stable snapshot, and clears only its own version', async () => {
    expect(getRoomResume().ticket).toBeNull();
    expect(await saveRoomResume(ticket, null)).toBe('saved');
    const saved = getRoomResume();
    expect(saved.ticket).toEqual(ticket);
    expect(getRoomResume()).toBe(saved);
    const newer = { ...ticket, generation: 1 };
    expect(await saveRoomResume(newer, ticket)).toBe('saved');
    expect(await clearRoomResume(ticket)).toBe(false);
    expect(await saveRoomResume(ticket, ticket)).toBe('replaced');
    expect(getRoomResume().ticket).toEqual(newer);
    expect(await clearRoomResume(newer)).toBe(true);
    expect(localStorage.getItem(ROOM_RESUME_KEY)).toBeNull();
  });

  it('does not overwrite another tab or room after losing its storage ownership', async () => {
    await saveRoomResume(ticket, null);
    const other = { ...ticket, code: 'UVWXYZ', matchId: 'other-round', resumeToken: 'other-token' };
    await saveRoomResume(other, ticket);
    expect(await saveRoomResume({ ...ticket, generation: 1 }, ticket)).toBe('replaced');
    expect(await clearRoomResume(ticket)).toBe(false);
    expect(getRoomResume().ticket).toEqual(other);
  });

  it('serializes a stale clear against a competing accepted replacement', async () => {
    await saveRoomResume(ticket, null);
    const newer = { ...ticket, generation: 1 };
    const read = localStorage.getItem.bind(localStorage);
    let replacement: ReturnType<typeof saveRoomResume> | undefined;
    vi.spyOn(localStorage, 'getItem').mockImplementationOnce((key) => {
      const raw = read(key);
      replacement = saveRoomResume(newer, ticket);
      return raw;
    });
    const cleared = await clearRoomResume(ticket);
    expect(replacement).toBeDefined();
    const saved = await replacement;
    expect([
      { saved: 'saved', cleared: false },
      { saved: 'replaced', cleared: true },
    ]).toContainEqual({ saved, cleared });
    expect(getRoomResume().ticket).toEqual(saved === 'saved' ? newer : null);
  });

  it('updates a membership lease inside the lock before its queued save and clear', async () => {
    const lease = new RoomResumeLease();
    const first = lease.save(ticket);
    const newer = lease.save({ ...ticket, generation: 1 });
    const cleared = lease.forget(ticket.code, ticket.resumeToken);
    expect(await Promise.all([first, newer, cleared])).toEqual(['saved', 'saved', true]);
    expect(getRoomResume().ticket).toBeNull();
  });

  it('keeps a queued rematch save after clearing the previous round', async () => {
    const lease = new RoomResumeLease();
    const next = { ...ticket, matchId: 'next-round' };
    expect(await Promise.all([
      lease.save(ticket),
      lease.forget(ticket.code, ticket.resumeToken),
      lease.save(next),
    ])).toEqual(['saved', true, 'saved']);
    expect(getRoomResume().ticket).toEqual(next);
  });

  it('invalidates an account credential even when its earlier save is still queued', async () => {
    const lease = new RoomResumeLease();
    const accountTicket = { ...ticket, accountSessionId: 'original-session-12345' };
    const saved = lease.save(accountTicket);
    forgetAccountRoom(accountTicket.accountSessionId);
    expect(await saved).toBe('saved');
    await vi.waitFor(() => expect(getRoomResume().ticket).toBeNull());
  });

  it('cannot clear another membership through a lease captured before joining it', async () => {
    await saveRoomResume(ticket, null);
    const lease = new RoomResumeLease();
    expect(await lease.forget('UVWXYZ', 'other-token')).toBe(false);
    expect(getRoomResume().ticket).toEqual(ticket);
    expect(await lease.forget(ticket.code, ticket.resumeToken)).toBe(true);
  });

  it('reports unavailable or denied locking without writing an unprotected credential', async () => {
    const write = vi.spyOn(localStorage, 'setItem');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.spyOn(navigator.locks, 'request').mockRejectedValue(new DOMException('Lock timed out', 'AbortError'));
    expect(await saveRoomResume(ticket, null)).toBe('unavailable');
    expect(timeout).toHaveBeenCalledWith(1000);
    expect(write).not.toHaveBeenCalled();
    vi.stubGlobal('navigator', {});
    expect(await saveRoomResume(ticket, null)).toBe('unavailable');
    expect(write).not.toHaveBeenCalled();
  });

  it('does not hide unexpected lock failures', async () => {
    vi.spyOn(navigator.locks, 'request').mockRejectedValue(new Error('Unexpected lock failure'));
    await expect(saveRoomResume(ticket, null)).rejects.toThrow('Unexpected lock failure');
  });

  it.each([
    '{broken', '{}', 'x'.repeat(1025),
    JSON.stringify({ ...ticket, code: 'not-a-room' }),
    JSON.stringify({ ...ticket, generation: -1 }),
    JSON.stringify({ ...ticket, generation: 1.5 }),
    JSON.stringify({ ...ticket, version: 2 }),
    JSON.stringify({ ...ticket, accountSessionId: 'bad' }),
    JSON.stringify({ ...ticket, seenAt: -1 }),
    JSON.stringify({ ...ticket, seenAt: 'now' }),
  ])('reports invalid saved data without accepting a recovery credential: %s', (raw) => {
    localStorage.setItem(ROOM_RESUME_KEY, raw);
    expect(getRoomResume()).toEqual({ ticket: null, error: 'Saved room information is invalid. Join a new room.' });
    expect(getRoomResume()).toBe(getRoomResume());
  });

  it('does not retain extra stored identity or payload fields', () => {
    localStorage.setItem(ROOM_RESUME_KEY, JSON.stringify({ ...ticket, name: 'Not retained', ownerId: 'private', replay: [] }));
    expect(getRoomResume().ticket).toEqual(ticket);
  });

  it('reports write/read failures without claiming durable recovery', async () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage blocked'); });
    expect(await saveRoomResume(ticket, null)).toBe('unavailable');
    expect(getRoomResume().ticket).toBeNull();
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('Storage blocked'); });
    expect(getRoomResume().error).toContain('could not be read');
  });

  it('reports an unreadable existing credential as unavailable rather than replaced by another tab', async () => {
    expect(await saveRoomResume(ticket, null)).toBe('saved');
    const write = vi.spyOn(localStorage, 'setItem');
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('Read denied'); });
    expect(await saveRoomResume({ ...ticket, generation: 1 }, ticket)).toBe('unavailable');
    expect(await saveRoomResume(ticket, null)).toBe('unavailable');
    expect(write).not.toHaveBeenCalled();
  });

  it('offers a ticket only within five minutes of the membership last being seen', async () => {
    expect(await saveRoomResume(ticket, null)).toBe('saved');
    expect(getRoomResume(ticket.seenAt + ROOM_RESUME_MAX_AGE_MS - 1).ticket).toEqual(ticket);
    expect(getRoomResume(ticket.seenAt + ROOM_RESUME_MAX_AGE_MS)).toEqual({ ticket: null, error: null });
    expect(getRoomResume(ticket.seenAt - ROOM_RESUME_MAX_AGE_MS)).toEqual({ ticket: null, error: null });
    const refreshed = { ...ticket, seenAt: ticket.seenAt + ROOM_RESUME_MAX_AGE_MS };
    expect(await new RoomResumeLease().save(refreshed)).toBe('saved');
    expect(getRoomResume(ticket.seenAt + ROOM_RESUME_MAX_AGE_MS).ticket).toEqual(refreshed);
  });

  it('hides a ticket saved before last-seen times existed without reporting it invalid', async () => {
    const { seenAt: _, ...legacy } = ticket;
    localStorage.setItem(ROOM_RESUME_KEY, JSON.stringify(legacy));
    expect(getRoomResume()).toEqual({ ticket: null, error: null });
    expect(await clearRoomResume({ ...ticket, seenAt: 0 })).toBe(true);
  });

  it('notifies subscribers when the displayed ticket expires', async () => {
    vi.useFakeTimers({ now: ticket.seenAt });
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    try {
      await saveRoomResume(ticket, null);
      const listener = vi.fn();
      const unsubscribe = subscribeRoomResume(listener);
      vi.advanceTimersByTime(ROOM_RESUME_MAX_AGE_MS - 1);
      expect(listener).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getRoomResume().ticket).toBeNull();
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates only the original account session ticket', async () => {
    const accountTicket = { ...ticket, accountSessionId: 'original-session-12345' };
    await saveRoomResume(accountTicket, null);
    forgetAccountRoom('another-session-12345');
    expect(getRoomResume().ticket).toEqual(accountTicket);
    forgetAccountRoom(accountTicket.accountSessionId);
    await vi.waitFor(() => expect(getRoomResume().ticket).toBeNull());
  });
});
