import { randomBytes } from 'node:crypto';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { GAMER_TAG_CHOICE_MS, isAccountMarker, isValidGamerTag } from '@neonfall/core/net/account';
import {
  AuthenticationRequired, googleOwnerId, privateCookie, type AccountPrincipal, type AccountSessions,
} from './session';
import type { AccountDirectory, AccountRecord } from '../accounts/AccountDirectory';
import { log } from '../log';

export interface GoogleAccount {
  subject: string;
}

export { GAMER_TAG_CHOICE_MS };

export class GamerTagRejected extends Error {
  readonly code: 'GAMER_TAG_REQUIRED' | 'GAMER_TAG_TAKEN' | 'GAMER_TAG_INVALID';

  constructor(code: GamerTagRejected['code']) {
    super(code === 'GAMER_TAG_REQUIRED' ? 'Choose a gamer tag to finish signing in.'
      : code === 'GAMER_TAG_TAKEN' ? 'That gamer tag is taken.' : 'That gamer tag is not allowed.');
    this.name = 'GamerTagRejected';
    this.code = code;
  }
}

export class AuthenticationUnavailable extends Error {
  constructor() {
    super('Google sign-in is temporarily unavailable.');
    this.name = 'AuthenticationUnavailable';
  }
}

export interface GoogleProvider {
  prepare(state: string, nonce: string): Promise<{ url: string; verifier: string }>;
  exchange(code: string, verifier: string, nonce: string): Promise<GoogleAccount>;
}

export interface GoogleOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export class GoogleIdentity implements GoogleProvider {
  private readonly client: OAuth2Client;
  private readonly clientId: string;

  constructor(options: GoogleOptions, client?: OAuth2Client) {
    this.clientId = options.clientId;
    this.client =
      client ??
      new OAuth2Client({ ...options, transporterOptions: { timeout: 8_000, retry: false } });
  }

  async prepare(state: string, nonce: string): Promise<{ url: string; verifier: string }> {
    const { codeVerifier, codeChallenge } = await this.client.generateCodeVerifierAsync();
    return {
      verifier: codeVerifier,
      url: this.client.generateAuthUrl({
        scope: ['openid'],
        access_type: 'online',
        state,
        nonce,
        code_challenge: codeChallenge!,
        code_challenge_method: CodeChallengeMethod.S256,
        prompt: 'select_account',
        include_granted_scopes: false,
      }),
    };
  }

  async exchange(code: string, verifier: string, nonce: string): Promise<GoogleAccount> {
    let idToken: string | null | undefined;
    try {
      const { tokens } = await this.client.getToken({ code, codeVerifier: verifier });
      idToken = tokens.id_token;
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      // Only the status: Gaxios errors carry the request, including the authorization code.
      log.warn('googleTokenExchangeFailed', { status });
      if (status === 400 || status === 401) throw new AuthenticationRequired();
      throw new AuthenticationUnavailable();
    }
    if (!idToken || idToken.length > 8192) throw new AuthenticationRequired();
    try {
      const ticket = await this.client.verifyIdToken({ idToken, audience: this.clientId });
      const claims = ticket.getPayload();
      const tokenNonce = (claims as { nonce?: unknown } | undefined)?.nonce;
      if (
        !claims ||
        !['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) ||
        claims.aud !== this.clientId ||
        tokenNonce !== nonce ||
        !claims.sub ||
        claims.sub.length > 255 ||
        !Number.isSafeInteger(claims.exp) ||
        !Number.isSafeInteger(claims.iat) ||
        claims.exp <= Date.now() / 1000 ||
        claims.iat > Date.now() / 1000 + 60 ||
        (claims.azp !== undefined && claims.azp !== this.clientId)
      ) {
        throw new AuthenticationRequired();
      }
      return { subject: claims.sub };
    } catch (error) {
      if (error instanceof AuthenticationRequired) {
        log.warn('googleIdTokenRejected', { reason: 'claims' });
        throw error;
      }
      const unavailable = (error as { name?: string })?.name === 'GaxiosError';
      log.warn('googleIdTokenRejected', { reason: unavailable ? 'unavailable' : 'invalid' });
      if (unavailable) throw new AuthenticationUnavailable();
      throw new AuthenticationRequired();
    }
  }
}

interface Transaction {
  attemptId: string;
  state: string;
  nonce: string;
  verifier: string;
  origin: string;
  expiresAt: number;
  phase: 'waiting' | 'exchanging' | 'ready' | 'naming' | 'claiming' | 'failed';
  identity: GoogleAccount | null;
}

export type SignInResult =
  | { principal: AccountPrincipal; cookie: string }
  | { needsGamerTag: true; flowCookie: string };

export class GoogleTransactions {
  private readonly provider: GoogleProvider;
  private readonly sessions: AccountSessions;
  private readonly directory: AccountDirectory;
  private readonly now: () => number;
  private readonly transactions = new Map<string, Transaction>();
  private pending = 0;

  constructor(provider: GoogleProvider, sessions: AccountSessions, directory: AccountDirectory, now: () => number = Date.now) {
    this.provider = provider;
    this.sessions = sessions;
    this.directory = directory;
    this.now = now;
  }

  async start(attemptId: string, origin: string, cookie: string | undefined) {
    if (!isAccountMarker(attemptId)) throw new AuthenticationRequired();
    this.sweep();
    const old = privateCookie(cookie, this.sessions.flowCookieName);
    if (old) this.transactions.delete(old);
    if (this.transactions.size >= 256) throw new AuthenticationUnavailable();
    const flow = randomBytes(32).toString('base64url');
    const transaction: Transaction = {
      attemptId,
      origin,
      state: randomBytes(32).toString('base64url'),
      nonce: randomBytes(32).toString('base64url'),
      verifier: '',
      expiresAt: this.now() + 300_000,
      phase: 'waiting',
      identity: null,
    };
    this.transactions.set(flow, transaction);
    try {
      const prepared = await this.provider.prepare(transaction.state, transaction.nonce);
      transaction.verifier = prepared.verifier;
      return { authorizationUrl: prepared.url, cookie: this.sessions.flowCookie(flow) };
    } catch {
      this.transactions.delete(flow);
      throw new AuthenticationUnavailable();
    }
  }

  async callback(
    state: string,
    code: string | null,
    cookie: string | undefined,
    expected?: { attemptId: string; origin: string },
  ) {
    const { flow, transaction } = this.get(cookie);
    if (transaction.state !== state || transaction.phase !== 'waiting' ||
      (expected && (transaction.attemptId !== expected.attemptId || transaction.origin !== expected.origin)))
      throw new AuthenticationRequired();
    transaction.phase = 'failed';
    const result = { attemptId: transaction.attemptId, origin: transaction.origin, ok: false };
    if (!code || code.length > 4096) return result;
    if (this.pending >= 8) throw new AuthenticationUnavailable();
    transaction.phase = 'exchanging';
    this.pending++;
    const exchange = this.provider
      .exchange(code, transaction.verifier, transaction.nonce)
      .finally(() => {
        this.pending--;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const identity = await Promise.race([
        exchange,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new AuthenticationUnavailable()), 8_000);
          timer.unref();
        }),
      ]);
      if (this.transactions.get(flow) !== transaction || transaction.expiresAt <= this.now())
        throw new AuthenticationRequired();
      transaction.identity = identity;
      transaction.phase = 'ready';
      return { ...result, ok: true };
    } catch {
      transaction.phase = 'failed';
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async complete(attemptId: string, origin: string, cookie: string | undefined): Promise<SignInResult> {
    const { flow, transaction } = this.get(cookie);
    if (
      transaction.attemptId !== attemptId ||
      transaction.origin !== origin ||
      transaction.phase !== 'ready' ||
      !transaction.identity
    )
      throw new AuthenticationRequired();
    const { subject } = transaction.identity;
    transaction.phase = 'claiming';
    let account: AccountRecord | null;
    try {
      account = await this.directory.find(googleOwnerId(subject));
    } catch (error) {
      if (transaction.phase === 'claiming') transaction.phase = 'ready';
      throw error;
    }
    // Cancelled, replaced or expired while the directory answered: no session for it.
    if (!this.live(flow, transaction)) throw new AuthenticationRequired();
    if (account === null) {
      transaction.phase = 'naming';
      transaction.expiresAt = this.now() + GAMER_TAG_CHOICE_MS;
      return { needsGamerTag: true, flowCookie: this.sessions.flowCookie(flow, GAMER_TAG_CHOICE_MS / 1000) };
    }
    this.transactions.delete(flow);
    return this.sessions.issue(subject, account.gamerTag, account.account);
  }

  /** Claims the chosen tag for an account that has none and finishes its sign-in. */
  async claimGamerTag(attemptId: string, origin: string, cookie: string | undefined, gamerTag: string) {
    const { flow, transaction } = this.get(cookie);
    if (
      transaction.attemptId !== attemptId ||
      transaction.origin !== origin ||
      transaction.phase !== 'naming' ||
      !transaction.identity
    )
      throw new AuthenticationRequired();
    if (!isValidGamerTag(gamerTag)) throw new GamerTagRejected('GAMER_TAG_INVALID');
    const { subject } = transaction.identity;
    transaction.phase = 'claiming';
    let claimed: Awaited<ReturnType<AccountDirectory['claim']>>;
    try {
      claimed = await this.directory.claim(googleOwnerId(subject), gamerTag, this.now());
    } finally {
      if (transaction.phase === 'claiming') transaction.phase = 'naming';
    }
    // A claim that landed stays claimed, but a cancelled, replaced or expired attempt gets no session.
    if (!this.live(flow, transaction)) throw new AuthenticationRequired();
    if (claimed.status === 'taken') throw new GamerTagRejected('GAMER_TAG_TAKEN');
    this.transactions.delete(flow);
    if (claimed.status === 'claimed') log.info('gamerTagClaimed', { tag: log.tag(googleOwnerId(subject)) });
    return this.sessions.issue(subject, claimed.gamerTag, claimed.account);
  }

  cancel(attemptId: string, origin: string, cookie: string | undefined): void {
    const { flow, transaction } = this.get(cookie);
    if (transaction.attemptId !== attemptId || transaction.origin !== origin)
      throw new AuthenticationRequired();
    this.transactions.delete(flow);
  }

  sweep(): void {
    for (const [flow, transaction] of this.transactions) {
      if (transaction.expiresAt <= this.now()) this.transactions.delete(flow);
    }
  }

  private live(flow: string, transaction: Transaction): boolean {
    return this.transactions.get(flow) === transaction && transaction.expiresAt > this.now();
  }

  private get(cookie: string | undefined) {
    const flow = privateCookie(cookie, this.sessions.flowCookieName);
    const transaction = flow ? this.transactions.get(flow) : undefined;
    if (!flow || !transaction || transaction.expiresAt <= this.now())
      throw new AuthenticationRequired();
    return { flow, transaction };
  }
}
