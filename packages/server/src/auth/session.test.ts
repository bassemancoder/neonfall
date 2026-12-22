import { randomBytes } from 'node:crypto';
import { parseSetCookie } from 'cookie';
import { decodeJwt, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  AccountSessions,
  AuthenticationRequired,
  googleOwnerId,
  privateCookie,
  SESSION_SECONDS,
} from './session';

const secret = randomBytes(32).toString('base64url');
const origin = 'http://localhost:8787';
const now = 1_800_000_000_000;
const ACCOUNT = 'Acct_incarnation-00001';
const cookieHeader = (cookie: string) => {
  const parsed = parseSetCookie(cookie);
  return `${parsed.name}=${parsed.value}`;
};

describe('first-party account sessions', () => {
  it('issues a private HttpOnly session independent of Google token expiry', async () => {
    const sessions = new AccountSessions({ secret, origin, now: () => now });
    const issued = await sessions.issue('google-subject', 'NeoFox', ACCOUNT);
    expect(parseSetCookie(issued.cookie)).toMatchObject({
      name: 'neonfall-local-session',
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
      maxAge: SESSION_SECONDS,
    });
    expect(issued.cookie).not.toContain('google-subject');
    const later = new AccountSessions({ secret, origin, now: () => now + 2 * 60 * 60_000 });
    expect(await later.verify(cookieHeader(issued.cookie), issued.principal.sessionId)).toEqual(
      issued.principal,
    );
    expect(issued.principal.ownerId).toBe(googleOwnerId('google-subject'));
    expect(issued.principal.ownerId.length).toBeLessThanOrEqual(64);
    expect(issued.principal.leaderboardName).toBe('NeoFox');
    expect(issued.principal.account).toBe(ACCOUNT);
    expect(decodeJwt(parseSetCookie(issued.cookie).value!)).toMatchObject({ name: 'NeoFox', acc: ACCOUNT, version: 3 });
  });

  it('shares stable account ownership but not session markers', async () => {
    const sessions = new AccountSessions({ secret, origin });
    const first = await sessions.issue('same', 'NeoFox', ACCOUNT);
    const second = await sessions.issue('same', 'NeoFox', ACCOUNT);
    expect(first.principal.ownerId).toBe(second.principal.ownerId);
    expect(first.principal.sessionId).not.toBe(second.principal.sessionId);
    await expect(
      sessions.verify(cookieHeader(second.cookie), first.principal.sessionId),
    ).rejects.toThrow(AuthenticationRequired);
    expect(googleOwnerId('other')).not.toBe(first.principal.ownerId);
  });

  it.each(['Alex M.', 'abcd', 'abcdefghijk', 'Neo Fox', ''])('never issues a session without a valid gamer tag: %j', async (name) => {
    await expect(new AccountSessions({ secret, origin }).issue('same-account', name, ACCOUNT)).rejects.toThrow(AuthenticationRequired);
  });

  it.each(['', 'short', 'a'.repeat(23), 'a'.repeat(21) + '='])('never issues a session without an account incarnation: %j', async (account) => {
    await expect(new AccountSessions({ secret, origin }).issue('same-account', 'NeoFox', account)).rejects.toThrow(AuthenticationRequired);
  });

  it('verifies the same protected session across the existing Neonfall shard hosts', async () => {
    const first = new AccountSessions({
      secret,
      origin: 'https://s0.neonfall.example.com',
      cookieDomain: 'neonfall.example.com',
    });
    const second = new AccountSessions({
      secret,
      origin: 'https://s1.neonfall.example.com',
      cookieDomain: 'neonfall.example.com',
    });
    const issued = await first.issue('google-subject', 'NeoFox', ACCOUNT);
    expect(await second.verify(cookieHeader(issued.cookie), issued.principal.sessionId)).toEqual(
      issued.principal,
    );
  });

  it('rejects expiry, unknown signing keys, tampering and duplicate cookies', async () => {
    const sessions = new AccountSessions({ secret, origin, now: () => now });
    const issued = await sessions.issue('subject', 'NeoFox', ACCOUNT);
    const header = cookieHeader(issued.cookie);
    await expect(
      new AccountSessions({ secret, origin, now: () => now + SESSION_SECONDS * 1000 }).verify(
        header,
      ),
    ).rejects.toThrow(AuthenticationRequired);
    await expect(
      new AccountSessions({
        secret: randomBytes(32).toString('base64url'),
        origin,
        now: () => now,
      }).verify(header),
    ).rejects.toThrow(AuthenticationRequired);
    await expect(sessions.verify(`${header}tampered`)).rejects.toThrow(AuthenticationRequired);
    await expect(sessions.verify(`${header}; ${header}`)).rejects.toThrow(AuthenticationRequired);
    await expect(sessions.verify(undefined)).rejects.toThrow(AuthenticationRequired);
    expect(() => privateCookie('a'.repeat(8193), 'session')).toThrow(AuthenticationRequired);
  });

  it.each([
    { issuer: 'another-app' },
    { audience: 'another-service' },
    { algorithm: 'HS384' },
    { lifetime: SESSION_SECONDS + 1 },
    { issuedAt: now / 1000 + 10 },
    { owner: 'guest-id' },
    { version: 2 },
    { name: undefined },
    { name: '' },
    { name: 'A'.repeat(11) },
    { name: 'Alex M.' },
    { name: '<Alex>' },
    { acc: undefined },
    { acc: 'short' },
    { acc: 42 },
  ])('rejects signed claims outside the session contract: %j', async (change) => {
    const token = await new SignJWT({
      sid: randomBytes(24).toString('base64url'), version: change.version ?? 3,
      name: 'name' in change ? change.name : 'NeoFox',
      acc: 'acc' in change ? change.acc : ACCOUNT,
    })
      .setProtectedHeader({ alg: change.algorithm ?? 'HS256', typ: 'JWT' })
      .setIssuer(change.issuer ?? 'neonfall')
      .setAudience(change.audience ?? 'neonfall-account')
      .setSubject(change.owner ?? googleOwnerId('subject'))
      .setIssuedAt(change.issuedAt ?? now / 1000)
      .setExpirationTime(now / 1000 + (change.lifetime ?? SESSION_SECONDS))
      .sign(Buffer.from(secret, 'base64url'));
    await expect(
      new AccountSessions({ secret, origin, now: () => now }).verify(
        `neonfall-local-session=${token}`,
      ),
    ).rejects.toThrow(AuthenticationRequired);
  });

  it('scopes production cookies to Neonfall and uses a host-only login transaction', async () => {
    const options = {
      secret,
      origin: 'https://s0.neonfall.example.com',
      cookieDomain: 'neonfall.example.com',
    };
    const sessions = new AccountSessions(options);
    const issued = await sessions.issue('subject', 'NeoFox', ACCOUNT);
    expect(parseSetCookie(issued.cookie)).toMatchObject({
      name: '__Secure-neonfall-session',
      domain: 'neonfall.example.com',
      secure: true,
      httpOnly: true,
    });
    expect(parseSetCookie(sessions.flowCookie('flow'))).toMatchObject({
      name: '__Host-neonfall-flow',
      secure: true,
      httpOnly: true,
    });
    expect(parseSetCookie(sessions.flowCookie('flow')).domain).toBeUndefined();
    expect(parseSetCookie(sessions.clearCookie())).toMatchObject({
      name: '__Secure-neonfall-session',
      domain: 'neonfall.example.com',
      maxAge: 0,
    });
    expect(() => new AccountSessions({ ...options, cookieDomain: 'example.com' })).toThrow();
    expect(() => new AccountSessions({ secret, origin: 'http://192.168.1.2:8787' })).toThrow();
    expect(() => new AccountSessions({ secret: 'short', origin })).toThrow();
  });
});
