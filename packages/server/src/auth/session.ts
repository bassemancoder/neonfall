import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { parseCookie, stringifySetCookie } from 'cookie';
import { jwtVerify, SignJWT } from 'jose';
import {
  ACCOUNT_OWNER_PREFIX,
  isAccountMarker,
  isAccountName,
  isAccountOwnerId,
  type AccountSession,
} from '@neonfall/core/net/account';

export const SESSION_SECONDS = 30 * 24 * 60 * 60;
// Version 3 names the account by its gamer tag; earlier sessions carried a Google-derived name.
const SESSION_VERSION = 3;
const ISSUER = 'neonfall';
const AUDIENCE = 'neonfall-account';

export interface AccountPrincipal extends AccountSession {
  readonly ownerId: string;
  /** The account's incarnation when this session was issued; a recreated account has another. */
  readonly account: string;
}

const ACCOUNT_ID = /^[A-Za-z0-9_-]{22}$/;

export class AuthenticationRequired extends Error {
  constructor() {
    super('Sign in again to use your account.');
    this.name = 'AuthenticationRequired';
  }
}

export function googleOwnerId(subject: string): string {
  return (
    ACCOUNT_OWNER_PREFIX +
    createHash('sha256')
      .update(JSON.stringify(['https://accounts.google.com', subject]))
      .digest('base64url')
  );
}

export function privateCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  if (header.length > 8192) throw new AuthenticationRequired();
  const values = header
    .split(';')
    .map((part) => parseCookie(part)[name])
    .filter((value) => value !== undefined);
  if (values.length > 1) throw new AuthenticationRequired();
  return values[0] ?? null;
}

export interface SessionOptions {
  secret: string;
  origin: string;
  cookieDomain?: string;
  now?: () => number;
}

export class AccountSessions {
  readonly cookieName: string;
  readonly flowCookieName: string;
  private readonly key: Uint8Array;
  private readonly secure: boolean;
  private readonly domain: string | undefined;
  private readonly now: () => number;

  constructor(options: SessionOptions) {
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(options.secret) ||
      Buffer.from(options.secret, 'base64url').length !== 32
    ) {
      throw new Error('AUTH_SESSION_SECRET must be a 32-byte base64url key.');
    }
    const origin = new URL(options.origin);
    if (
      origin.origin !== options.origin ||
      (origin.protocol !== 'https:' &&
        !(
          origin.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
        ))
    ) {
      throw new Error('Authentication requires HTTPS or a localhost HTTP origin.');
    }
    if (
      options.cookieDomain !== undefined &&
      (origin.protocol !== 'https:' ||
        // The site host (<label>.<zone>), never the zone itself, which would share cookies with every sibling site.
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/.test(options.cookieDomain) ||
        !(
          origin.hostname === options.cookieDomain ||
          origin.hostname.endsWith(`.${options.cookieDomain}`)
        ))
    ) {
      throw new Error('The account cookie domain must be the site host that contains the auth server.');
    }
    this.key = Buffer.from(options.secret, 'base64url');
    this.secure = origin.protocol === 'https:';
    this.domain = options.cookieDomain;
    this.cookieName = this.secure ? '__Secure-neonfall-session' : 'neonfall-local-session';
    this.flowCookieName = this.secure ? '__Host-neonfall-flow' : 'neonfall-local-flow';
    this.now = options.now ?? Date.now;
  }

  /** Keys for other signed tokens, derived so that none of them can pass as a session. */
  derivedKey(purpose: string): Buffer {
    return Buffer.from(hkdfSync('sha256', this.key, Buffer.alloc(0), purpose, 32));
  }

  async issue(subject: string, gamerTag: string, account: string): Promise<{ principal: AccountPrincipal; cookie: string }> {
    if (!subject || subject.length > 255 || !isAccountName(gamerTag) || !ACCOUNT_ID.test(account)) {
      throw new AuthenticationRequired();
    }
    const issuedAt = Math.floor(this.now() / 1000);
    const principal = {
      ownerId: googleOwnerId(subject),
      sessionId: randomBytes(24).toString('base64url'),
      expiresAt: (issuedAt + SESSION_SECONDS) * 1000,
      leaderboardName: gamerTag,
      account,
    };
    const token = await new SignJWT({ sid: principal.sessionId, name: principal.leaderboardName, acc: account, version: SESSION_VERSION })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(principal.ownerId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + SESSION_SECONDS)
      .sign(this.key);
    return { principal, cookie: this.sessionCookie(token, SESSION_SECONDS) };
  }

  async verify(header: string | undefined, expectedSession?: string): Promise<AccountPrincipal> {
    const token = privateCookie(header, this.cookieName);
    if (
      !token ||
      token.length > 2048 ||
      (expectedSession !== undefined && !isAccountMarker(expectedSession))
    ) {
      throw new AuthenticationRequired();
    }
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        typ: 'JWT',
        issuer: ISSUER,
        audience: AUDIENCE,
        currentDate: new Date(this.now()),
        requiredClaims: ['sub', 'iat', 'exp', 'sid'],
      });
      if (
        payload.version !== SESSION_VERSION ||
        !isAccountMarker(payload.sid) ||
        !isAccountOwnerId(payload.sub) ||
        !isAccountName(payload.name) ||
        typeof payload.acc !== 'string' ||
        !ACCOUNT_ID.test(payload.acc) ||
        !Number.isSafeInteger(payload.iat) ||
        !Number.isSafeInteger(payload.exp) ||
        payload.iat! > Math.floor(this.now() / 1000) ||
        payload.exp! - payload.iat! > SESSION_SECONDS ||
        payload.exp! <= payload.iat! ||
        (expectedSession !== undefined && expectedSession !== payload.sid)
      ) {
        throw new AuthenticationRequired();
      }
      return {
        ownerId: payload.sub, sessionId: payload.sid, expiresAt: payload.exp! * 1000, leaderboardName: payload.name,
        account: payload.acc,
      };
    } catch {
      throw new AuthenticationRequired();
    }
  }

  clearCookie(): string {
    return this.sessionCookie('', 0);
  }

  flowCookie(value: string, maxAge = 300): string {
    return stringifySetCookie({
      name: this.flowCookieName,
      value,
      path: '/',
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      maxAge,
    });
  }

  private sessionCookie(value: string, maxAge: number): string {
    return stringifySetCookie({
      name: this.cookieName,
      value,
      path: '/',
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      maxAge,
      ...(this.domain === undefined ? {} : { domain: this.domain }),
    });
  }
}
