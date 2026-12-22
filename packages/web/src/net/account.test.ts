import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountIdentity, AccountRequired, AccountStore } from './account';
import { getConnectivity, setConnectivity } from './connectivity';

afterEach(() => {
  setConnectivity('offline', '');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(resolve = (configured: string) => Promise.resolve(configured)) {
  vi.useFakeTimers();
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const popup = { closed: false, close: vi.fn(), location: { href: 'about:blank' } };
  const target = new EventTarget();
  Object.assign(target, { open: vi.fn(() => popup), location: { origin: SITE } });
  vi.stubGlobal('window', target);
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  const resolver = vi.fn(resolve);
  const store = new AccountStore('http://localhost:8787', resolver);
  const dispose = store.mount();
  const response = (body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  const message = (
    origin = SITE,
    source: unknown = popup,
    data: Record<string, unknown> = { state: 'google-state', code: 'google-code' },
  ) => {
    const event = new Event('message');
    Object.assign(event, { origin, source, data: { type: 'neonfall-google-callback', ...data } });
    target.dispatchEvent(event);
  };
  return { store, request, popup, values, dispose, response, message, resolver };
}

const SITE = 'http://localhost:4173';

describe('optional account lifetime', () => {
  it('offers a restore only for a saved, unexpired session on a configured auth server', () => {
    const { store, values, dispose } = fixture();
    expect(store.canRestore()).toBe(false);
    values.set('neonfall.account.v1', JSON.stringify({ sessionId: 'a'.repeat(32), expiresAt: Date.now() + 60_000 }));
    expect(store.canRestore()).toBe(true);
    expect(new AccountStore('').canRestore()).toBe(false);
    values.set('neonfall.account.v1', JSON.stringify({ sessionId: 'a'.repeat(32), expiresAt: Date.now() - 1 }));
    expect(store.canRestore()).toBe(false);
    dispose();
  });

  it('makes no auth request for guests, including enabling Online', () => {
    const { request, dispose } = fixture();
    setConnectivity('online', 'GuestOne');
    expect(request).not.toHaveBeenCalled();
    dispose();
  });

  it('accepts only the owned popup on the site origin and keeps only a non-credential marker in storage', async () => {
    const { store, request, popup, values, dispose, response, message } = fixture();
    setConnectivity('online', 'PlayerOne');
    request.mockImplementation(() =>
      response({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=test' }),
    );
    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    const attemptId = JSON.parse(request.mock.calls[0][1]!.body as string).attemptId as string;
    expect(popup.location.href).toContain('https://accounts.google.com/');
    message('https://evil.example');
    message('http://localhost:8787');
    message(undefined, {});
    expect(request).toHaveBeenCalledTimes(1);
    const session = { sessionId: 'session-marker-123456', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' };
    request.mockImplementationOnce(() => response({ ok: true })).mockImplementation(() => response(session));
    message();
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls[1][0]).toBe('http://localhost:8787/auth/google/exchange');
    expect(JSON.parse(request.mock.calls[1][1]!.body as string)).toEqual({ attemptId, state: 'google-state', code: 'google-code' });
    expect(request.mock.calls[2][0]).toBe('http://localhost:8787/auth/google/complete');
    expect(store.getSnapshot().account?.sessionId).toBe(session.sessionId);
    expect(store.getSnapshot().account?.leaderboardName).toBe('AlexM');
    expect([...values.values()]).toEqual([JSON.stringify({ sessionId: session.sessionId, expiresAt: session.expiresAt })]);
    expect(popup.close).toHaveBeenCalled();
    expect(request.mock.calls[1][1]?.credentials).toBe('include');
    dispose();
  });

  it('signs in through the sign-in shard app the map routes to now, for every step of the attempt', async () => {
    const { store, request, dispose, response, message, resolver } = fixture(() => Promise.resolve('https://s0-b.example'));
    setConnectivity('online', 'PlayerOne');
    request.mockImplementationOnce(() => response({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }))
      .mockImplementationOnce(() => response({ ok: true }))
      .mockImplementation(() => response({ sessionId: 'session-marker-123456', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' }));
    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    message();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolver).toHaveBeenCalledWith('http://localhost:8787', expect.anything(), true);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://s0-b.example/auth/google/start', 'https://s0-b.example/auth/google/exchange', 'https://s0-b.example/auth/google/complete',
    ]);
    dispose();
  });

  it('fails the attempt when Google returns no code or the exchange is rejected', async () => {
    const { store, request, popup, dispose, response, message } = fixture();
    setConnectivity('online', 'PlayerOne');
    request.mockImplementation(() => response({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }));
    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    message(undefined, undefined, { state: 'google-state', code: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toMatchObject({ status: 'unavailable', error: 'Google sign-in did not complete.' });
    expect(popup.close).toHaveBeenCalled();
    expect(request.mock.calls.at(-1)![0]).toBe('http://localhost:8787/auth/google/cancel');

    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    request.mockImplementation(() => response({ ok: false }));
    message();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toMatchObject({ status: 'unavailable', account: null });
    expect(request.mock.calls.some(([url]) => String(url).endsWith('/auth/google/complete'))).toBe(false);
    dispose();
  });

  it('closes the Google window on Offline and ignores an already-returning callback', async () => {
    const { store, request, popup, dispose, response, message } = fixture();
    setConnectivity('online', 'PlayerOne');
    request.mockImplementation(() =>
      response({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }),
    );
    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    setConnectivity('offline', 'PlayerOne');
    message();
    setConnectivity('online', 'PlayerOne');
    await vi.advanceTimersByTimeAsync(360_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(popup.close).toHaveBeenCalled();
    expect(store.getSnapshot().account).toBeNull();
    dispose();
  });

  it('does not adopt a late cookie response after cancellation', async () => {
    const { store, request, values, dispose, response, message } = fixture();
    setConnectivity('online', 'PlayerOne');
    request.mockImplementation(() =>
      response({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }),
    );
    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    let release!: (response: Response) => void;
    request.mockImplementationOnce(() => response({ ok: true })).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    message();
    await vi.advanceTimersByTimeAsync(0);
    setConnectivity('offline', 'PlayerOne');
    release(
      new Response(
        JSON.stringify({ sessionId: 'late-session-123456', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().account).toBeNull();
    expect(values.size).toBe(0);
    dispose();
  });

  it('requires a matching stored session during restoration', async () => {
    const { store, request, values, dispose, response } = fixture();
    values.set(
      'neonfall.account.v1',
      JSON.stringify({ sessionId: 'remembered-marker-123', expiresAt: Date.now() + 60_000 }),
    );
    request.mockImplementation(() =>
      response({ sessionId: 'different-marker-1234', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' }),
    );
    setConnectivity('online', 'PlayerOne');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toMatchObject({ status: 'guest', error: null });
    expect(store.getSnapshot().account).toBeNull();
    dispose();
  });

  it('revokes account request leases on expiry, logout and old network permissions', () => {
    setConnectivity('online', 'PlayerOne');
    const identity = new AccountIdentity(
      { sessionId: 'account-marker-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' },
      getConnectivity(),
    );
    identity.require();
    identity.revoke();
    expect(() => identity.require()).toThrow();
    const expired = new AccountIdentity(
      { sessionId: 'account-marker-12345', expiresAt: Date.now() - 1, leaderboardName: 'AlexM' },
      getConnectivity(),
    );
    expect(() => expired.require()).toThrow(AccountRequired);
    const old = new AccountIdentity(
      { sessionId: 'account-marker-12345', expiresAt: Date.now() + 60_000, leaderboardName: 'AlexM' },
      getConnectivity(),
    );
    setConnectivity('offline', 'PlayerOne');
    setConnectivity('online', 'PlayerOne');
    expect(() => old.require()).toThrow();
  });

  it('restores a marker-only session using only the server public name', async () => {
    const { store, request, values, dispose, response } = fixture();
    const marker = { sessionId: 'remembered-marker-123', expiresAt: Date.now() + 60_000 };
    values.set('neonfall.account.v1', JSON.stringify({ ...marker, leaderboardName: 'Forged name' }));
    request.mockImplementation(() => response({ ...marker, leaderboardName: 'AlexM' }));
    setConnectivity('online', 'PlayerOne');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().account?.leaderboardName).toBe('AlexM');
    expect(values.get('neonfall.account.v1')).toBe(JSON.stringify(marker));
    dispose();
  });

  it('does not restore a legacy response without a verified public name', async () => {
    const { store, request, values, dispose, response } = fixture();
    const marker = { sessionId: 'remembered-marker-123', expiresAt: Date.now() + 60_000 };
    values.set('neonfall.account.v1', JSON.stringify(marker));
    request.mockImplementation(() => response(marker));
    setConnectivity('online', 'PlayerOne');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toMatchObject({ status: 'guest', error: null });
    expect(store.getSnapshot().account).toBeNull();
    dispose();
  });

  it.each([401, 429, 503, 'timeout', 'malformed'] as const)('silently handles automatic restore failure: %s', async (failure) => {
    const { store, request, values, dispose } = fixture();
    const marker = { sessionId: 'remembered-marker-123', expiresAt: Date.now() + 60_000 };
    values.set('neonfall.account.v1', JSON.stringify(marker));
    request.mockImplementation(async () => {
      if (failure === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
      return new Response(failure === 'malformed' ? '{' : '{}', { status: typeof failure === 'number' ? failure : 200 });
    });
    setConnectivity('online', 'GuestOne');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toEqual({ status: 'guest', account: null, error: null, tagChoice: null });
    expect(values.get('neonfall.account.v1')).toBe(failure === 401 ? undefined : JSON.stringify(marker));
    dispose();
  });

  it('does not let a failed restore clear a newer marker or an explicit sign-in attempt', async () => {
    const { store, request, values, dispose, response } = fixture();
    const first = { sessionId: 'remembered-marker-123', expiresAt: Date.now() + 60_000 };
    const newer = { ...first, sessionId: 'newer-session-1234567' };
    values.set('neonfall.account.v1', JSON.stringify(first));
    let release!: (value: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    setConnectivity('online', 'GuestOne');
    await vi.advanceTimersByTimeAsync(0);
    request.mockImplementation(() => response({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }));
    store.signIn();
    values.set('neonfall.account.v1', JSON.stringify(newer));
    release(new Response('{}', { status: 401 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(values.get('neonfall.account.v1')).toBe(JSON.stringify(newer));
    expect(store.getSnapshot()).toMatchObject({ status: 'signing-in', error: null });
    dispose();
  });

  it('keeps explicit sign-in failures visible until cancelled', async () => {
    const { store, request, dispose } = fixture();
    setConnectivity('online', 'GuestOne');
    request.mockRejectedValue(new TypeError('Network failure'));
    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toMatchObject({ status: 'unavailable', error: 'Google sign-in is unavailable.' });
    store.cancel();
    expect(store.getSnapshot()).toEqual({ status: 'guest', account: null, error: null, tagChoice: null });
    dispose();
  });

  it('silently expires a restored account and revokes its lease', async () => {
    const { store, request, values, dispose, response } = fixture();
    const marker = { sessionId: 'remembered-marker-123', expiresAt: Date.now() + 1000 };
    values.set('neonfall.account.v1', JSON.stringify(marker));
    request.mockImplementation(() => response({ ...marker, leaderboardName: 'AlexM' }));
    setConnectivity('online', 'GuestOne');
    await vi.advanceTimersByTimeAsync(0);
    const account = store.getSnapshot().account!;
    await vi.advanceTimersByTimeAsync(1000);
    expect(account.signal.aborted).toBe(true);
    expect(store.getSnapshot()).toEqual({ status: 'guest', account: null, error: null, tagChoice: null });
    expect(values.size).toBe(0);
    dispose();
  });

  async function awaitingTag() {
    const context = fixture();
    const { store, request, response, message } = context;
    setConnectivity('online', 'PlayerOne');
    request.mockImplementationOnce(() => response({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }))
      .mockImplementationOnce(() => response({ ok: true }))
      .mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ error: 'Choose a gamer tag to finish signing in.', code: 'GAMER_TAG_REQUIRED' }), { status: 409 })));
    store.signIn();
    await vi.advanceTimersByTimeAsync(0);
    message();
    await vi.advanceTimersByTimeAsync(0);
    return context;
  }

  it('asks a new account for its gamer tag and signs in only once one is claimed', async () => {
    const { store, request, popup, values, dispose, response } = await awaitingTag();
    expect(store.getSnapshot()).toMatchObject({ status: 'choosing-tag', account: null, tagChoice: { claiming: false, problem: null } });
    expect(popup.close).toHaveBeenCalled();
    expect(values.size).toBe(0);
    request.mockImplementationOnce(() => Promise.resolve(new Response('{}', { status: 409 })));
    store.chooseGamerTag('NeoFox');
    expect(store.getSnapshot().tagChoice).toEqual({ claiming: true, problem: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toMatchObject({ status: 'choosing-tag', tagChoice: { claiming: false, problem: 'taken' } });
    const session = { sessionId: 'session-marker-123456', expiresAt: Date.now() + 60_000, leaderboardName: 'Pixel_Owl' };
    request.mockImplementationOnce(() => response(session));
    store.chooseGamerTag('Pixel_Owl');
    await vi.advanceTimersByTimeAsync(0);
    const [url, init] = request.mock.calls.at(-1)!;
    expect(url).toBe('http://localhost:8787/auth/google/gamer-tag');
    expect(JSON.parse(init!.body as string)).toMatchObject({ gamerTag: 'Pixel_Owl' });
    expect(store.getSnapshot()).toMatchObject({ status: 'signed-in', tagChoice: null });
    expect(store.getSnapshot().account?.leaderboardName).toBe('Pixel_Owl');
    expect([...values.values()]).toEqual([JSON.stringify({ sessionId: session.sessionId, expiresAt: session.expiresAt })]);
    dispose();
  });

  it('stays a guest when the gamer tag choice is cancelled or runs out of time', async () => {
    const first = await awaitingTag();
    first.request.mockImplementation(() => first.response({ cancelled: true }));
    first.store.cancel();
    expect(first.store.getSnapshot()).toEqual({ status: 'guest', account: null, error: null, tagChoice: null });
    expect(first.request.mock.calls.at(-1)![0]).toBe('http://localhost:8787/auth/google/cancel');
    first.dispose();

    const second = await awaitingTag();
    second.request.mockImplementation(() => second.response({ cancelled: true }));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(second.store.getSnapshot()).toMatchObject({ status: 'unavailable', account: null, error: 'Sign-in timed out.' });
    second.dispose();
  });

  it('signs out locally once the account is deleted', async () => {
    const { store, request, values, dispose, response } = fixture();
    const marker = { sessionId: 'remembered-marker-123', expiresAt: Date.now() + 60_000 };
    values.set('neonfall.account.v1', JSON.stringify(marker));
    request.mockImplementation(() => response({ ...marker, leaderboardName: 'AlexM' }));
    setConnectivity('online', 'GuestOne');
    await vi.advanceTimersByTimeAsync(0);
    const account = store.getSnapshot().account!;
    store.forgetDeleted(account);
    expect(account.signal.aborted).toBe(true);
    expect(store.getSnapshot()).toMatchObject({ status: 'guest', account: null });
    expect(values.size).toBe(0);
    dispose();
  });
});
