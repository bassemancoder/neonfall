import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { parseSetCookie } from 'cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_CHECK_MS, AccountAuth, accountAuthFromEnvironment } from './http';
import { AccountSessions, AuthenticationRequired, googleOwnerId } from './session';
import { MemoryAccountDirectory } from '../accounts/AccountDirectory';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});
const origin = 'http://localhost:4173';
const marker = () => randomBytes(24).toString('base64url');
const header = (cookie: string) => {
  const parsed = parseSetCookie(cookie);
  return `${parsed.name}=${parsed.value}`;
};

async function fixture() {
  const sessions = new AccountSessions({
    secret: randomBytes(32).toString('base64url'),
    origin: 'http://localhost:8787',
  });
  const exchange = vi.fn(async () => ({ subject: 'google-subject' }));
  const directory = new MemoryAccountDirectory();
  let at = Date.now();
  const auth = new AccountAuth({
    sessions,
    origins: [origin],
    directory,
    now: () => at,
    google: {
      prepare: async (state, nonce) => ({
        url: `https://accounts.google.com/?state=${state}&nonce=${nonce}`,
        verifier: 'verifier',
      }),
      exchange,
    },
  });
  const server = createServer((request, response) => {
    void auth.handle(request, response, new URL(request.url!, 'http://localhost'));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port.');
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      ...init,
      headers: { Origin: origin, ...init.headers },
    });
  const post = (path: string, attemptId: string, cookie = '', extra: Record<string, unknown> = {}) =>
    call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ attemptId, ...extra }),
    });
  const begin = async (attemptId = marker()) => {
    const start = await post('/auth/google/start', attemptId);
    const cookie = header(start.headers.get('set-cookie')!);
    const { authorizationUrl } = (await start.json()) as { authorizationUrl: string };
    return { attemptId, cookie, state: new URL(authorizationUrl).searchParams.get('state')! };
  };
  return { sessions, call, post, begin, exchange, directory, auth, advance: (ms: number) => { at += ms; } };
}

describe('account HTTP endpoints', () => {
  it('finishes only under the matching origin, flow cookie and explicit client completion', async () => {
    const { call, post, begin, directory } = await fixture();
    const { attemptId, cookie, state } = await begin();
    expect((await post('/auth/google/exchange', attemptId, '', { state, code: 'code' })).status).toBe(401);
    const ready = await post('/auth/google/exchange', attemptId, cookie, { state, code: 'code' });
    expect(ready.status).toBe(200);
    expect(ready.headers.get('set-cookie')).toBeNull();
    expect(ready.headers.get('access-control-allow-credentials')).toBe('true');
    expect(ready.headers.get('cache-control')).toBe('private, no-store');
    expect(await ready.json()).toEqual({ ok: true });
    // One exchange per transaction: a replayed state cannot restart it.
    expect((await post('/auth/google/exchange', attemptId, cookie, { state, code: 'code' })).status).toBe(401);
    const needsTag = await post('/auth/google/complete', attemptId, cookie);
    expect(needsTag.status).toBe(409);
    expect(await needsTag.json()).toMatchObject({ code: 'GAMER_TAG_REQUIRED' });
    expect(parseSetCookie(needsTag.headers.get('set-cookie')!).maxAge).toBe(600);
    const malformed = await post('/auth/google/gamer-tag', attemptId, cookie, { gamerTag: 'no' });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: expect.any(String), code: 'GAMER_TAG_INVALID' });
    const unreadable = await call('/auth/google/gamer-tag', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{',
    });
    expect(unreadable.status).toBe(400);
    expect(await unreadable.json()).toMatchObject({ code: 'GAMER_TAG_INVALID' });
    await directory.claim(googleOwnerId('other-subject'), 'Taken1');
    const taken = await post('/auth/google/gamer-tag', attemptId, cookie, { gamerTag: 'TAKEN1' });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ code: 'GAMER_TAG_TAKEN' });
    const completed = await post('/auth/google/gamer-tag', attemptId, cookie, { gamerTag: 'NeoFox' });
    expect(completed.status).toBe(200);
    const session = (await completed.json()) as { sessionId: string; expiresAt: number };
    expect(session).toEqual({ sessionId: expect.any(String), expiresAt: expect.any(Number), leaderboardName: 'NeoFox' });
    const accountCookie = header(completed.headers.getSetCookie()[0]);
    const account = await call('/auth/session', {
      headers: { Cookie: accountCookie, 'X-Neonfall-Session': session.sessionId },
    });
    expect(await account.json()).toEqual(session);
    expect(account.headers.get('cache-control')).toBe('private, no-store');
    expect(
      (
        await call('/auth/session', {
          headers: { Cookie: accountCookie, 'X-Neonfall-Session': marker() },
        })
      ).status,
    ).toBe(401);
    expect((await post('/auth/google/complete', attemptId, cookie)).status).toBe(401);
    const logout = await call('/auth/logout', {
      method: 'POST',
      headers: { Cookie: accountCookie, 'X-Neonfall-Session': session.sessionId },
    });
    expect(logout.status).toBe(200);
    expect(parseSetCookie(logout.headers.get('set-cookie')!).maxAge).toBe(0);

    const again = await begin();
    await post('/auth/google/exchange', again.attemptId, again.cookie, { state: again.state, code: 'code' });
    const returning = await post('/auth/google/complete', again.attemptId, again.cookie);
    expect(returning.status).toBe(200);
    expect(await returning.json()).toMatchObject({ leaderboardName: 'NeoFox' });
  });

  it('stops honouring a session once its account is deleted', async () => {
    const { call, post, begin, directory, auth, advance } = await fixture();
    const signIn = async () => {
      const { attemptId, cookie, state } = await begin();
      await post('/auth/google/exchange', attemptId, cookie, { state, code: 'code' });
      let completed = await post('/auth/google/complete', attemptId, cookie);
      if (completed.status === 409) completed = await post('/auth/google/gamer-tag', attemptId, cookie, { gamerTag: 'NeoFox' });
      const session = (await completed.json()) as { sessionId: string };
      return { Cookie: header(completed.headers.getSetCookie()[0]), 'X-Neonfall-Session': session.sessionId };
    };
    const owner = googleOwnerId('google-subject');
    const old = await signIn();
    expect((await call('/auth/session', { headers: old })).status).toBe(200);
    // Deleted by another shard: this one honours the session until its check expires.
    await directory.delete(owner, (await directory.find(owner))!.account);
    expect((await call('/auth/session', { headers: old })).status).toBe(200);
    advance(ACCOUNT_CHECK_MS);
    expect((await call('/auth/session', { headers: old })).status).toBe(401);

    // Made again with the same tag: the new session works at once, the old one never again.
    auth.forget(owner);
    const fresh = await signIn();
    expect((await call('/auth/session', { headers: fresh })).status).toBe(200);
    expect((await call('/auth/session', { headers: old })).status).toBe(401);
    advance(ACCOUNT_CHECK_MS);
    expect((await call('/auth/session', { headers: old })).status).toBe(401);
    expect((await call('/auth/session', { headers: fresh })).status).toBe(200);
  });

  it('checks sessions against the account as each shard reads it, never refusing a newer session from cache', async () => {
    let at = 1_800_000_000_000;
    class SharedDirectory extends MemoryAccountDirectory {
      override readonly shared = true;
    }
    const directory = new SharedDirectory();
    const sessions = new AccountSessions({ secret: randomBytes(32).toString('base64url'), origin: 'http://localhost:8787', now: () => at });
    const [issuer, other] = [0, 1].map(() => new AccountAuth({ sessions, origins: [origin], directory, now: () => at }));
    const owner = googleOwnerId('recreated');
    const signIn = async () => {
      const claimed = await directory.claim(owner, 'NeoFox');
      if (claimed.status === 'taken') throw new Error('taken');
      const issued = await sessions.issue('recreated', 'NeoFox', claimed.account);
      return { cookie: header(issued.cookie), marker: issued.principal.sessionId, account: claimed.account };
    };
    const check = (shard: AccountAuth, session: { cookie: string; marker: string }) =>
      shard.verifySocket(session.cookie, origin, session.marker);
    const find = vi.spyOn(directory, 'find');
    const old = await signIn();
    await check(other!, old);
    at += 10_000;
    await directory.delete(owner, old.account);
    issuer!.forget(owner);
    find.mockClear();
    await expect(check(issuer!, old)).rejects.toThrow(AuthenticationRequired);
    expect(find).not.toHaveBeenCalled();
    // The other shard honours its cached answer until it expires, then reads the deletion just before the account is made again.
    await expect(check(other!, old)).resolves.toMatchObject({ leaderboardName: 'NeoFox' });
    at += ACCOUNT_CHECK_MS;
    await expect(check(other!, old)).rejects.toThrow(AuthenticationRequired);
    expect(find).toHaveBeenCalledOnce();

    const fresh = await signIn();
    await expect(check(issuer!, fresh)).resolves.toMatchObject({ leaderboardName: 'NeoFox' });
    await expect(check(other!, fresh)).resolves.toMatchObject({ leaderboardName: 'NeoFox' });
    find.mockClear();
    await expect(check(other!, old)).rejects.toThrow(AuthenticationRequired);
    await expect(check(other!, fresh)).resolves.toMatchObject({ leaderboardName: 'NeoFox' });
    expect(find).not.toHaveBeenCalled();
    at += ACCOUNT_CHECK_MS;
    await expect(check(other!, old)).rejects.toThrow(AuthenticationRequired);
    await expect(check(issuer!, old)).rejects.toThrow(AuthenticationRequired);
  });

  it('keeps a deletion recorded while an older read was in flight', async () => {
    class SharedDirectory extends MemoryAccountDirectory {
      override readonly shared = true;
    }
    const directory = new SharedDirectory();
    const sessions = new AccountSessions({ secret: randomBytes(32).toString('base64url'), origin: 'http://localhost:8787' });
    const auth = new AccountAuth({ sessions, origins: [origin], directory });
    const owner = googleOwnerId('racing');
    const claimed = await directory.claim(owner, 'NeoFox');
    if (claimed.status === 'taken') throw new Error('taken');
    const issued = await sessions.issue('racing', 'NeoFox', claimed.account);
    const session = [header(issued.cookie), origin, issued.principal.sessionId] as const;
    let answer!: () => void;
    vi.spyOn(directory, 'find').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return { gamerTag: 'NeoFox', account: claimed.account };
    });
    const pending = auth.verifySocket(...session);
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    await directory.delete(owner, claimed.account);
    auth.forget(owner);
    answer();
    await expect(pending).resolves.toMatchObject({ leaderboardName: 'NeoFox' });
    await expect(auth.verifySocket(...session)).rejects.toThrow(AuthenticationRequired);
  });

  it('exchanges only for the attempt and origin that started the flow, and reports a rejected code', async () => {
    const { call, post, begin, exchange } = await fixture();
    const first = await begin();
    expect((await post('/auth/google/exchange', marker(), first.cookie, { state: first.state, code: 'code' })).status).toBe(401);
    expect(exchange).not.toHaveBeenCalled();
    const foreign = await call('/auth/google/exchange', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json', Cookie: first.cookie },
      body: JSON.stringify({ attemptId: first.attemptId, state: first.state, code: 'code' }),
    });
    expect(foreign.status).toBe(403);
    for (const invalid of [{ state: first.state }, { state: first.state, code: '' }, { state: 'bad state', code: 'code' },
      { state: first.state, code: 'x'.repeat(4097) }]) {
      expect((await post('/auth/google/exchange', first.attemptId, first.cookie, invalid)).status).toBe(400);
    }
    expect((await post('/auth/google/exchange', first.attemptId, first.cookie, { state: 'wrong-state', code: 'code' })).status).toBe(401);
    expect(exchange).not.toHaveBeenCalled();

    const second = await begin();
    exchange.mockRejectedValueOnce(new Error('rejected'));
    const rejected = await post('/auth/google/exchange', second.attemptId, second.cookie, { state: second.state, code: 'code' });
    expect(await rejected.json()).toEqual({ ok: false });
    expect((await post('/auth/google/complete', second.attemptId, second.cookie)).status).toBe(401);
  });

  it('rejects foreign origins, form posts and logout without explicit session proof', async () => {
    const { call, post, exchange } = await fixture();
    const foreign = await call('/auth/google/start', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
    expect(
      (await call('/auth/google/start', { method: 'POST', body: 'attemptId=anything' })).status,
    ).toBe(400);
    expect((await post('/auth/logout', marker())).status).toBe(401);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('bounds login attempts before a provider exchange', async () => {
    const { post, exchange } = await fixture();
    for (let index = 0; index < 5; index++)
      expect((await post('/auth/google/start', marker())).status).toBe(200);
    expect((await post('/auth/google/start', marker())).status).toBe(429);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('keeps all-absent configuration guest-only and rejects incomplete or overly broad scopes', () => {
    expect(accountAuthFromEnvironment({})).toBeUndefined();
    expect(() => accountAuthFromEnvironment({ GOOGLE_CLIENT_ID: 'id' })).toThrow('Incomplete');
    const base = {
      AUTH_SESSION_SECRET: randomBytes(32).toString('base64url'),
      AUTH_SERVER_URL: 'http://localhost:8787',
      AUTH_ALLOWED_ORIGINS: origin,
    };
    expect(accountAuthFromEnvironment(base)).toBeInstanceOf(AccountAuth);
    expect(() => accountAuthFromEnvironment({ ...base, AUTH_ALLOWED_ORIGINS: '*' })).toThrow();
    expect(() => accountAuthFromEnvironment({ ...base, GOOGLE_CLIENT_ID: 'id' })).toThrow('Google');
    expect(() =>
      accountAuthFromEnvironment({
        ...base,
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: 'secret',
        GOOGLE_REDIRECT_URI: 'https://evil.example',
      }),
    ).toThrow('redirect');
    const google = { ...base, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' };
    expect(accountAuthFromEnvironment({ ...google, GOOGLE_REDIRECT_URI: `${origin}/auth/google/callback.html` }))
      .toBeInstanceOf(AccountAuth);
    // The per-app callback is retired: every app now shares the site's static callback page.
    expect(() => accountAuthFromEnvironment({ ...google, GOOGLE_REDIRECT_URI: 'http://localhost:8787/auth/google/callback' }))
      .toThrow('redirect');
    expect(() => accountAuthFromEnvironment({ ...google, GOOGLE_REDIRECT_URI: 'https://other.example/auth/google/callback.html' }))
      .toThrow('redirect');
  });

  it('scopes the cookie domain to exactly an allowed site, never a parent domain', () => {
    const production = {
      AUTH_SESSION_SECRET: randomBytes(32).toString('base64url'),
      AUTH_SERVER_URL: 'https://s0-a.play.example.org',
      AUTH_ALLOWED_ORIGINS: 'https://play.example.org',
    };
    expect(accountAuthFromEnvironment({ ...production, AUTH_COOKIE_DOMAIN: 'play.example.org' })).toBeInstanceOf(AccountAuth);
    for (const cookieDomain of ['example.org', 'other.example.org', 's0-a.play.example.org']) {
      expect(() => accountAuthFromEnvironment({ ...production, AUTH_COOKIE_DOMAIN: cookieDomain })).toThrow('cookie domain');
    }
    expect(() => accountAuthFromEnvironment({ ...production, AUTH_ALLOWED_ORIGINS: 'http://play.example.org', AUTH_COOKIE_DOMAIN: 'play.example.org' }))
      .toThrow('cookie domain');
  });
});
