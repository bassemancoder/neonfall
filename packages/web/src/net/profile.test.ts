import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isProfileView, type ProfileView } from '@neonfall/core/net/profile';
import { AccountIdentity } from './account';
import { getConnectivity, setConnectivity } from './connectivity';
import { fetchProfile } from './profile';

const shards = [{ id: 0, url: 'http://s0', accepting: true }, { id: 1, url: 'http://s1', accepting: true }];
const view: ProfileView = { gamerTag: 'Player1', serverNow: 1, unlocks: [], dailyModes: [], dailyStreak: { length: 0, lastCompletedDate: null } };
const identity = () => new AccountIdentity({ sessionId: 'profile-session-1234', expiresAt: Date.now() + 60_000, leaderboardName: view.gamerTag }, getConnectivity());
beforeEach(() => { setConnectivity('online', 'Player1'); });
afterEach(() => { setConnectivity('offline', ''); });

describe('private profile transport', () => {
  it('uses authenticated no-store reads and fails over without sending identity in the URL', async () => {
    const account = identity();
    let attempts = 0;
    const request = vi.fn<typeof fetch>(async (_url, options) => {
      expect(options).toMatchObject({ cache: 'no-store', credentials: 'include', headers: { 'X-Neonfall-Session': account.sessionId } });
      return ++attempts === 1 ? new Response('', { status: 503 }) : Response.json(view);
    });
    expect(await fetchProfile(account, { shards, request, random: () => 0 })).toEqual(view);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual(['http://s1/account/profile', 'http://s0/account/profile']);
  });

  it('never fetches Offline or returns a response after cancellation', async () => {
    const account = identity();
    const controller = new AbortController();
    const request = vi.fn<typeof fetch>(async () => { controller.abort(); return Response.json(view); });
    expect(await fetchProfile(account, { shards, request, signal: controller.signal })).toBeNull();
    setConnectivity('offline', 'Player1');
    request.mockClear();
    expect(await fetchProfile(account, { shards, request })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects another account and duplicate grants while tolerating new achievement IDs', async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ ...view, gamerTag: 'Other1' }));
    expect(await fetchProfile(identity(), { shards, request })).toBeNull();
    const grant = { id: 'future_badge', definitionVersion: 2, unlockedAt: 1 };
    expect(isProfileView({ ...view, unlocks: [grant] })).toBe(true);
    expect(isProfileView({ ...view, unlocks: [grant, grant] })).toBe(false);
    expect(isProfileView({ ...view, dailyStreak: { lastCompletedDate: '2026-02-30', length: 1 } })).toBe(false);
  });
});