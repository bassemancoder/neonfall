import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AccountSession as ContractAccountSession, AuthCancelled, AuthExchanged, AuthStartResponse, GamerTagError, HttpError, SignedOut,
} from '@neonfall/contract/types';
import {
  ACCOUNT_SESSION_HEADER,
  isAccountMarker,
} from '@neonfall/core/net/account';
import { readJsonBody } from '../http/body';
import { routeLabel } from '../http/accessLog';
import { errorFields, log } from '../log';
import { validateAuthAttempt, validateAuthExchange, validateGamerTagClaim } from '@neonfall/contract/validators';
import { clientIp, trustProxyFromEnvironment } from '../net/clientIp';
import { RateLimiter } from '../rateLimit';
import { MemoryAccountDirectory, type AccountDirectory, type AccountRecord } from '../accounts/AccountDirectory';
import {
  AuthenticationUnavailable,
  GamerTagRejected,
  GoogleIdentity,
  GoogleTransactions,
  type GoogleProvider,
} from './google';
import { AccountSessions, AuthenticationRequired, SESSION_SECONDS, type AccountPrincipal } from './session';

export interface AuthOptions {
  sessions: AccountSessions;
  origins: readonly string[];
  google?: GoogleProvider;
  directory?: AccountDirectory;
  now?: () => number;
  trustProxy?: boolean;
}

/** A deleted account's sessions stop working within this long on other shards. */
export const ACCOUNT_CHECK_MS = 30_000;
/** A cached answer that refuses a session is read again after this long, so a newly made account works everywhere. */
export const ACCOUNT_RECHECK_MS = 2_000;
/** Clock difference tolerated between the shard that issued a session and the one checking it. */
const ACCOUNT_CLOCK_SLACK_MS = 5_000;
const ACCOUNT_CHECK_LIMIT = 10_000;

function publicSession(principal: AccountPrincipal): ContractAccountSession {
  return { sessionId: principal.sessionId, expiresAt: principal.expiresAt, leaderboardName: principal.leaderboardName };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.setHeader('Content-Type', 'application/json');
  response.writeHead(status);
  response.end(JSON.stringify(body));
}

function jsonError(response: ServerResponse, status: number, message: string): void {
  const body: HttpError = { error: message };
  json(response, status, body);
}

export const GOOGLE_CALLBACK_PATH = '/auth/google/callback.html';

export class AccountAuth {
  readonly sessions: AccountSessions;
  readonly directory: AccountDirectory;
  private readonly origins: readonly string[];
  private readonly transactions: GoogleTransactions | null;
  private readonly requests: RateLimiter;
  private readonly starts: RateLimiter;
  private readonly trustProxy: boolean;
  private readonly now: () => number;
  // A memory directory elsewhere than the sign-in process has never seen the account, so it cannot judge.
  private readonly checksAccounts: boolean;
  private readonly checked = new Map<string, { record: AccountRecord | null; at: number }>();

  constructor(options: AuthOptions) {
    if (
      !options.origins.length ||
      options.origins.some((value) => {
        const origin = new URL(value);
        return (
          origin.origin !== value ||
          (origin.protocol !== 'https:' &&
            !(
              origin.protocol === 'http:' &&
              ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
            ))
        );
      })
    )
      throw new Error('Authentication requires explicit HTTPS or localhost frontend origins.');
    this.sessions = options.sessions;
    this.origins = [...options.origins];
    this.trustProxy = options.trustProxy ?? false;
    this.directory = options.directory ?? new MemoryAccountDirectory();
    this.checksAccounts = this.directory.shared || options.google !== undefined;
    this.transactions = options.google
      ? new GoogleTransactions(options.google, options.sessions, this.directory, options.now)
      : null;
    const now = options.now ?? Date.now;
    this.now = now;
    this.requests = new RateLimiter({ capacity: 30, refillMs: 2000, now });
    this.starts = new RateLimiter({ capacity: 5, refillMs: 20_000, now });
  }

  originAllowed(origin: string | undefined): boolean {
    return origin !== undefined && this.origins.includes(origin);
  }

  cors(request: IncomingMessage, response: ServerResponse): void {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Vary', `Origin, Cookie, ${ACCOUNT_SESSION_HEADER}`);
    if (!this.originAllowed(request.headers.origin)) return;
    response.setHeader('Access-Control-Allow-Origin', request.headers.origin!);
    response.setHeader('Access-Control-Allow-Credentials', 'true');
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    response.setHeader(
      'Access-Control-Allow-Headers',
      `content-type,content-encoding,prefer,${ACCOUNT_SESSION_HEADER.toLowerCase()}`,
    );
  }

  verifyRequest(request: IncomingMessage): Promise<AccountPrincipal> {
    return this.verifySocket(
      request.headers.cookie,
      request.headers.origin,
      request.headers[ACCOUNT_SESSION_HEADER.toLowerCase()],
    );
  }

  verifySocket(
    cookie: string | undefined,
    origin: string | undefined,
    expected: unknown,
  ): Promise<AccountPrincipal> {
    if (!this.originAllowed(origin) || !isAccountMarker(expected))
      return Promise.reject(new AuthenticationRequired());
    return this.sessions.verify(cookie, expected).then(async (principal) => {
      if (await this.accountCurrent(principal)) return principal;
      throw new AuthenticationRequired();
    });
  }

  /** Forgets what this process knows of an account, as after deleting it. */
  forget(ownerId: string): void {
    this.remember(ownerId, null);
  }

  private remember(ownerId: string, record: AccountRecord | null): void {
    this.checked.delete(ownerId);
    if (this.checked.size >= ACCOUNT_CHECK_LIMIT) this.checked.delete(this.checked.keys().next().value!);
    this.checked.set(ownerId, { record, at: this.now() });
  }

  /** Whether the session belongs to the account as it exists now: a deleted or recreated account's sessions do not. */
  private async accountCurrent(principal: AccountPrincipal): Promise<boolean> {
    if (!this.checksAccounts) return true;
    const matches = (record: AccountRecord | null) =>
      record !== null && record.account === principal.account && record.gamerTag === principal.leaderboardName;
    const cached = this.checked.get(principal.ownerId);
    const age = cached ? this.now() - cached.at : Infinity;
    // Sessions are always issued for SESSION_SECONDS; a refusal read before the session existed cannot judge it.
    const issuedAt = principal.expiresAt - SESSION_SECONDS * 1000;
    const judges = cached !== undefined && issuedAt < cached.at - ACCOUNT_CLOCK_SLACK_MS;
    if (cached && age < ACCOUNT_CHECK_MS && (matches(cached.record) || (age < ACCOUNT_RECHECK_MS && judges)))
      return matches(cached.record);
    let record: AccountRecord | null;
    try {
      record = await this.directory.find(principal.ownerId);
    } catch (error) {
      // An outage should not sign everyone out: the signed session stands on its own until the check works again.
      log.warn('accountCheckUnavailable', errorFields(error));
      return true;
    }
    // A deletion or issuance recorded while this read was in flight is newer than its answer.
    if (this.checked.get(principal.ownerId) === cached) this.remember(principal.ownerId, record);
    return matches(record);
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    this.cors(request, response);
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, this.trustProxy);
    if (!this.requests.take(ip))
      return jsonError(response, 429, 'Too many account requests.');
    try {
      if (request.method === 'GET' && url.pathname === '/auth/google/callback') {
        if (!this.transactions) throw new AuthenticationUnavailable();
        const result = await this.transactions.callback(
          url.searchParams.get('state') ?? '',
          url.searchParams.has('error') ? null : url.searchParams.get('code'),
          request.headers.cookie,
        );
        const scriptNonce = randomBytes(18).toString('base64');
        const message = JSON.stringify({
          type: 'neonfall-google-result',
          attemptId: result.attemptId,
          ok: result.ok,
        });
        const parent = JSON.stringify(result.origin).replace(/</g, '\\u003c');
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader(
          'Content-Security-Policy',
          `default-src 'none'; script-src 'nonce-${scriptNonce}'; base-uri 'none'; frame-ancestors 'none'`,
        );
        response.writeHead(200);
        response.end(
          `<!doctype html><html><head><title>Neonfall sign-in</title><meta name="referrer" content="no-referrer"></head><body><p>${result.ok ? 'Sign-in complete. You can close this window.' : 'Sign-in did not complete. You can close this window.'}</p><script nonce="${scriptNonce}">history.replaceState(null,'','/auth/google/callback');if(window.opener)window.opener.postMessage(${message},${parent});</script></body></html>`,
        );
        return;
      }
      if (!this.originAllowed(request.headers.origin))
        return jsonError(response, 403, 'Account request origin denied.');
      if (request.method === 'OPTIONS') {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === 'GET' && url.pathname === '/auth/session') {
        return json(response, 200, publicSession(await this.verifyRequest(request)));
      }
      if (request.method !== 'POST') return jsonError(response, 404, 'Not found.');
      if (url.pathname === '/auth/logout') {
        await this.verifyRequest(request);
        response.setHeader('Set-Cookie', this.sessions.clearCookie());
        const body: SignedOut = { signedOut: true };
        return json(response, 200, body);
      }
      if (!this.transactions) throw new AuthenticationUnavailable();
      if (request.headers['content-encoding'])
        return json(response, 415, { error: 'Account requests must be uncompressed JSON.' });
      const body = await readJsonBody(request, 8192);
      const origin = request.headers.origin!;
      if (url.pathname === '/auth/google/gamer-tag') {
        if (!body.ok || !validateGamerTagClaim(body.value)) {
          const invalid: GamerTagError = { error: 'Invalid account request.', code: 'GAMER_TAG_INVALID' };
          return json(response, 400, invalid);
        }
        const { attemptId, gamerTag } = body.value;
        const claimed = await this.transactions.claimGamerTag(attemptId, origin, request.headers.cookie, gamerTag);
        this.remember(claimed.principal.ownerId, { gamerTag: claimed.principal.leaderboardName, account: claimed.principal.account });
        response.setHeader('Set-Cookie', [claimed.cookie, this.sessions.flowCookie('', 0)]);
        return json(response, 200, publicSession(claimed.principal));
      }
      if (url.pathname === '/auth/google/exchange') {
        if (!body.ok || !validateAuthExchange(body.value)) return jsonError(response, 400, 'Invalid account request.');
        const { attemptId, state, code } = body.value;
        const result = await this.transactions.callback(state, code, request.headers.cookie, { attemptId, origin });
        const responseBody: AuthExchanged = { ok: result.ok };
        return json(response, 200, responseBody);
      }
      if (!body.ok || !validateAuthAttempt(body.value)) {
        return jsonError(response, 400, 'Invalid account request.');
      }
      const { attemptId } = body.value;
      if (url.pathname === '/auth/google/start') {
        if (!this.starts.take(ip))
          return jsonError(response, 429, 'Too many sign-in attempts.');
        const started = await this.transactions.start(attemptId, origin, request.headers.cookie);
        response.setHeader('Set-Cookie', started.cookie);
        const responseBody: AuthStartResponse = { authorizationUrl: started.authorizationUrl };
        return json(response, 200, responseBody);
      }
      if (url.pathname === '/auth/google/complete') {
        const completed = await this.transactions.complete(
          attemptId,
          origin,
          request.headers.cookie,
        );
        if ('needsGamerTag' in completed) {
          response.setHeader('Set-Cookie', completed.flowCookie);
          throw new GamerTagRejected('GAMER_TAG_REQUIRED');
        }
        response.setHeader('Set-Cookie', [completed.cookie, this.sessions.flowCookie('', 0)]);
        this.remember(completed.principal.ownerId, { gamerTag: completed.principal.leaderboardName, account: completed.principal.account });
        return json(response, 200, publicSession(completed.principal));
      }
      if (url.pathname === '/auth/google/cancel') {
        this.transactions.cancel(attemptId, origin, request.headers.cookie);
        response.setHeader('Set-Cookie', this.sessions.flowCookie('', 0));
        const responseBody: AuthCancelled = { cancelled: true };
        return json(response, 200, responseBody);
      }
      jsonError(response, 404, 'Not found.');
    } catch (error) {
      if (error instanceof GamerTagRejected) {
        const body: GamerTagError = { error: error.message, code: error.code };
        return json(response, error.code === 'GAMER_TAG_INVALID' ? 400 : 409, body);
      }
      if (error instanceof AuthenticationRequired) log.info('accountRequestRejected', { route: routeLabel(request.url) });
      else log.warn('accountRequestFailed', { route: routeLabel(request.url), ...errorFields(error) });
      jsonError(response, error instanceof AuthenticationRequired ? 401 : 503,
        error instanceof AuthenticationRequired ? 'Sign in again to use your account.' : 'Account service unavailable.');
    }
  }

  sweep(): void {
    this.transactions?.sweep();
    this.requests.sweep();
    this.starts.sweep();
  }
}

export function accountAuthFromEnvironment(
  environment: NodeJS.ProcessEnv,
  directory?: AccountDirectory,
): AccountAuth | undefined {
  const {
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: clientSecret,
    GOOGLE_REDIRECT_URI: redirectUri,
    AUTH_SESSION_SECRET: secret,
    AUTH_SERVER_URL: serverUrl,
    AUTH_ALLOWED_ORIGINS: allowedOrigins,
    AUTH_COOKIE_DOMAIN: cookieDomain,
  } = environment;
  if (
    ![clientId, clientSecret, redirectUri, secret, serverUrl, allowedOrigins, cookieDomain].some(
      Boolean,
    )
  )
    return undefined;
  if (!secret || !serverUrl || !allowedOrigins)
    throw new Error(
      'Incomplete account configuration: session key, auth server URL and frontend origins are required.',
    );
  const origins = allowedOrigins
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  // Cookies are scoped to exactly the site the browser runs on, never a parent domain.
  if (cookieDomain && !origins.some((origin) => origin === `https://${cookieDomain}`))
    throw new Error('The account cookie domain must be the host of an allowed HTTPS frontend origin.');
  const sessions = new AccountSessions({
    secret,
    origin: serverUrl,
    ...(cookieDomain ? { cookieDomain } : {}),
  });
  const wantsGoogle = Boolean(clientId || clientSecret || redirectUri);
  if (wantsGoogle && (!clientId || !clientSecret || !redirectUri))
    throw new Error('Google sign-in requires a client ID, client secret and exact redirect URI.');
  // Google returns to the site's static callback page, which relays to whichever app started the attempt.
  if (redirectUri && !origins.some((origin) => redirectUri === `${origin}${GOOGLE_CALLBACK_PATH}`))
    throw new Error(`Google redirect URI must be an allowed frontend origin followed by ${GOOGLE_CALLBACK_PATH}.`);
  return new AccountAuth({
    sessions,
    trustProxy: trustProxyFromEnvironment(environment),
    origins,
    ...(directory ? { directory } : {}),
    ...(wantsGoogle
      ? {
          google: new GoogleIdentity({
            clientId: clientId!,
            clientSecret: clientSecret!,
            redirectUri: redirectUri!,
          }),
        }
      : {}),
  });
}
