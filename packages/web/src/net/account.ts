import {
  ACCOUNT_SESSION_HEADER,
  GAMER_TAG_CHOICE_MS,
  isAccountSession,
  isAccountSessionMarker,
  type AccountSession,
  type AccountSessionMarker,
} from '@neonfall/core/net/account';
import {
  getConnectivity,
  requireOnline,
  subscribeConnectivity,
  type NetworkPermission,
} from './connectivity';
import { forgetAccountRoom } from './roomResume';
import { authServerUrl } from './shards';
import {
  validateAccountSession, validateAuthExchanged, validateAuthStartResponse, validateGamerTagError,
} from '@neonfall/contract/validators';

const STORAGE_KEY = 'neonfall.account.v1';

export class AccountRequired extends Error {
  constructor() {
    super('Sign in again to use your account.');
    this.name = 'AccountRequired';
  }
}

export class AccountIdentity implements AccountSession {
  readonly sessionId: string;
  readonly expiresAt: number;
  readonly leaderboardName: string;
  readonly signal: AbortSignal;
  readonly permission: NetworkPermission;
  private readonly controller = new AbortController();

  constructor(session: AccountSession, permission: NetworkPermission) {
    this.sessionId = session.sessionId;
    this.expiresAt = session.expiresAt;
    this.leaderboardName = session.leaderboardName;
    this.permission = permission;
    this.signal = AbortSignal.any([permission.signal, this.controller.signal]);
  }

  require(): void {
    requireOnline(this.permission);
    this.signal.throwIfAborted();
    if (this.expiresAt <= Date.now()) throw new AccountRequired();
  }

  revoke(): void {
    this.controller.abort();
  }
}

export type GamerTagChoiceProblem = 'taken' | 'invalid' | 'unavailable';

/** A new account's sign-in waits here until the player picks a gamer tag. */
export interface GamerTagChoice {
  readonly claiming: boolean;
  readonly problem: GamerTagChoiceProblem | null;
}

interface AccountSnapshot {
  readonly status:
    'guest' | 'restoring' | 'signing-in' | 'choosing-tag' | 'signed-in' | 'signing-out' | 'unavailable';
  readonly account: AccountIdentity | null;
  readonly error: string | null;
  readonly tagChoice: GamerTagChoice | null;
}

interface LoginAttempt {
  id: string;
  popup: Window;
  controller: AbortController;
  permission: NetworkPermission;
  /** Start, exchange, completion and cancellation must reach the app holding this attempt. */
  serverUrl: string;
  completing: boolean;
  timeout: ReturnType<typeof setTimeout>;
  watch: ReturnType<typeof setInterval>;
}

export type AuthServerResolver = (configured: string, permission: NetworkPermission, force: boolean) => Promise<string>;

function stored(): AccountSessionMarker | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    return isAccountSessionMarker(value) ? value : null;
  } catch {
    return null;
  }
}

function remember(session: AccountSessionMarker | null): void {
  const previous = stored();
  if (previous && previous.sessionId !== session?.sessionId) forgetAccountRoom(previous.sessionId);
  try {
    if (session)
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ sessionId: session.sessionId, expiresAt: session.expiresAt }),
      );
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
}

function forgetIfCurrent(sessionId: string): void {
  if (stored()?.sessionId === sessionId) remember(null);
}

export class AccountStore {
  readonly serverUrl: string;
  private snapshot: AccountSnapshot = { status: 'guest', account: null, error: null, tagChoice: null };
  private readonly listeners = new Set<() => void>();
  private attempt: LoginAttempt | null = null;
  private request: AbortController | null = null;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private permissionSignal: AbortSignal | null = null;
  private generation = 0;
  private readonly resolveServer: AuthServerResolver;

  constructor(serverUrl: string, resolveServer: AuthServerResolver = (url, permission, force) => authServerUrl(url, permission, force)) {
    this.serverUrl = serverUrl;
    this.resolveServer = resolveServer;
  }

  getSnapshot = (): AccountSnapshot => this.snapshot;

  /** Whether going online would try to restore a saved, unexpired session. */
  canRestore(): boolean {
    const session = this.serverUrl ? stored() : null;
    return session !== null && session.expiresAt > Date.now();
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  mount(): () => void {
    const network = () => {
      const permission = getConnectivity();
      if (this.permissionSignal === permission.signal) return;
      this.permissionSignal = permission.signal;
      this.cancel(false);
      if (permission.mode === 'online') void this.restore();
    };
    const storage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      this.cancel(false);
      if (getConnectivity().mode === 'online') void this.restore();
    };
    const pagehide = () => this.cancel(false);
    const unsubscribe = subscribeConnectivity(network);
    window.addEventListener('message', this.receive);
    window.addEventListener('storage', storage);
    window.addEventListener('pagehide', pagehide);
    network();
    return () => {
      unsubscribe();
      window.removeEventListener('message', this.receive);
      window.removeEventListener('storage', storage);
      window.removeEventListener('pagehide', pagehide);
      this.cancel(false);
      this.permissionSignal = null;
    };
  }

  signIn = (): void => {
    const permission = getConnectivity();
    if (!this.serverUrl || permission.mode !== 'online' || this.snapshot.status === 'signing-out')
      return;
    this.cancel(false);
    const popup = window.open('about:blank', 'neonfall-google-login', 'popup,width=520,height=680');
    if (!popup) {
      this.update('unavailable', null, 'Sign-in window blocked.');
      return;
    }
    const controller = new AbortController();
    const attempt: LoginAttempt = {
      id: crypto.randomUUID(),
      popup,
      controller,
      permission,
      serverUrl: this.serverUrl,
      completing: false,
      timeout: setTimeout(() => this.failAttempt(attempt, 'Sign-in timed out.'), 300_000),
      watch: setInterval(() => {
        if (popup.closed && !attempt.completing) this.cancel();
      }, 500),
    };
    this.attempt = attempt;
    this.update('signing-in');
    void this.resolveServer(this.serverUrl, permission, true)
      .then((serverUrl) => {
        if (!this.current(attempt)) return null;
        attempt.serverUrl = serverUrl;
        return this.call('/auth/google/start', permission, controller.signal, {
          method: 'POST',
          body: JSON.stringify({ attemptId: attempt.id }),
        }, serverUrl);
      })
      .then(async (response) => {
        if (!response) return;
        if (!response.ok) throw new Error('Sign-in unavailable.');
        const value: unknown = await response.json();
        if (!validateAuthStartResponse(value)) throw new Error('Invalid sign-in response.');
        const url = new URL(value.authorizationUrl);
        if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth')
          throw new Error('Invalid sign-in destination.');
        if (!this.current(attempt)) return;
        popup.location.href = url.href;
      })
      .catch(() => this.failAttempt(attempt, 'Google sign-in is unavailable.'));
  };

  cancel = (notify = true): void => {
    const attempt = this.attempt;
    this.generation++;
    this.request?.abort();
    this.request = null;
    this.finishAttempt();
    this.update('guest');
    if (
      notify &&
      attempt &&
      !attempt.permission.signal.aborted &&
      getConnectivity().mode === 'online'
    ) {
      void this.call('/auth/google/cancel', attempt.permission, AbortSignal.timeout(8000), {
        method: 'POST',
        body: JSON.stringify({ attemptId: attempt.id }),
      }, attempt.serverUrl).catch(() => {});
    }
  };

  signOut = async (): Promise<void> => {
    const account = this.snapshot.account;
    if (!account) return;
    const permission = getConnectivity();
    remember(null);
    this.cancel(false);
    if (permission.mode !== 'online') return;
    const generation = this.generation;
    this.update('signing-out');
    try {
      const serverUrl = await this.resolveServer(this.serverUrl, permission, false);
      const response = await this.call('/auth/logout', permission, permission.signal, {
        method: 'POST',
        headers: { [ACCOUNT_SESSION_HEADER]: account.sessionId },
      }, serverUrl);
      if (!response.ok && response.status !== 401) throw new Error('Logout failed.');
      if (generation === this.generation) this.update('guest');
    } catch {
      if (generation === this.generation)
        this.update('unavailable', null, 'Sign-out could not be confirmed.');
    }
  };

  private async restore(): Promise<void> {
    if (!this.serverUrl) return;
    const session = stored();
    if (!session) return;
    if (session.expiresAt <= Date.now()) {
      remember(null);
      return;
    }
    const permission = getConnectivity();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.request = controller;
    this.update('restoring');
    try {
      const serverUrl = await this.resolveServer(this.serverUrl, permission, false);
      const response = await this.call('/auth/session', permission, controller.signal, {
        headers: { [ACCOUNT_SESSION_HEADER]: session.sessionId },
      }, serverUrl);
      if (generation !== this.generation || controller.signal.aborted || permission.signal.aborted ||
        stored()?.sessionId !== session.sessionId) return;
      if (response.status === 401) {
        forgetIfCurrent(session.sessionId);
        this.update('guest');
        return;
      }
      if (!response.ok) throw new AccountRequired();
      const value: unknown = await response.json();
      if (!validateAccountSession(value) || !isAccountSession(value) || value.sessionId !== session.sessionId)
        throw new AccountRequired();
      if (generation !== this.generation || controller.signal.aborted || permission.signal.aborted ||
        stored()?.sessionId !== session.sessionId)
        return;
      remember(value);
      this.accept(value, permission);
    } catch {
      if (generation === this.generation && !controller.signal.aborted && !permission.signal.aborted)
        this.update('guest');
    } finally {
      if (this.request === controller) this.request = null;
    }
  }

  private receive = (event: MessageEvent): void => {
    const attempt = this.attempt;
    // Google returns to the site's own static callback page, which relays its query here.
    if (
      !attempt ||
      !this.current(attempt) ||
      attempt.completing ||
      event.source !== attempt.popup ||
      event.origin !== window.location.origin ||
      typeof event.data !== 'object' ||
      event.data === null ||
      event.data.type !== 'neonfall-google-callback'
    )
      return;
    const { state, code } = event.data as { state?: unknown; code?: unknown };
    if (typeof state !== 'string' || !state || typeof code !== 'string' || !code) {
      this.failAttempt(attempt, 'Google sign-in did not complete.');
      return;
    }
    attempt.completing = true;
    const post = (path: string, body: unknown) => this.call(path, attempt.permission, attempt.controller.signal, {
      method: 'POST',
      body: JSON.stringify(body),
    }, attempt.serverUrl);
    void post('/auth/google/exchange', { attemptId: attempt.id, state, code })
      .then(async (response) => {
        const value: unknown = response.ok ? await response.json() : null;
        if (!validateAuthExchanged(value) || !value.ok) throw new AccountRequired();
        if (!this.current(attempt)) throw new AccountRequired();
        return post('/auth/google/complete', { attemptId: attempt.id });
      })
      .then(async (response) => {
        if (response.status === 409) {
          const value: unknown = await response.json();
          if (!validateGamerTagError(value) || value.code !== 'GAMER_TAG_REQUIRED') throw new AccountRequired();
          this.askForGamerTag(attempt);
          return;
        }
        if (!response.ok) throw new AccountRequired();
        const value: unknown = await response.json();
        if (!validateAccountSession(value) || !isAccountSession(value)) throw new AccountRequired();
        if (!this.current(attempt)) return;
        this.finishAttempt();
        remember(value);
        this.accept(value, attempt.permission);
      })
      .catch(() => this.failAttempt(attempt, 'Google sign-in did not complete.'));
  };

  /** Claims the chosen gamer tag for a new account and finishes its sign-in. */
  chooseGamerTag = (gamerTag: string): void => {
    const attempt = this.attempt;
    const choice = this.snapshot.tagChoice;
    if (!attempt || !this.current(attempt) || this.snapshot.status !== 'choosing-tag' || !choice || choice.claiming) return;
    this.update('choosing-tag', null, null, { claiming: true, problem: null });
    const retry = (problem: GamerTagChoiceProblem) => {
      if (this.current(attempt)) this.update('choosing-tag', null, null, { claiming: false, problem });
    };
    void this.call('/auth/google/gamer-tag', attempt.permission, attempt.controller.signal, {
      method: 'POST',
      body: JSON.stringify({ attemptId: attempt.id, gamerTag }),
    }, attempt.serverUrl)
      .then(async (response) => {
        if (response.status === 409) return retry('taken');
        if (response.status === 400) return retry('invalid');
        if (response.status === 401) return this.failAttempt(attempt, 'Sign-in timed out.');
        if (!response.ok) return retry('unavailable');
        const value: unknown = await response.json();
        if (!validateAccountSession(value) || !isAccountSession(value)) return retry('unavailable');
        if (!this.current(attempt)) return;
        this.finishAttempt();
        remember(value);
        this.accept(value, attempt.permission);
      })
      .catch(() => retry('unavailable'));
  };

  /** Signs out locally once the server has deleted the account, since its sessions no longer work. */
  forgetDeleted = (account: AccountIdentity): void => {
    if (this.snapshot.account !== account) return;
    remember(null);
    this.cancel(false);
  };

  private askForGamerTag(attempt: LoginAttempt): void {
    if (!this.current(attempt)) return;
    attempt.popup.close();
    clearTimeout(attempt.timeout);
    attempt.timeout = setTimeout(() => this.failAttempt(attempt, 'Sign-in timed out.'), GAMER_TAG_CHOICE_MS);
    this.update('choosing-tag', null, null, { claiming: false, problem: null });
  }

  private async call(
    path: string,
    permission: NetworkPermission,
    signal: AbortSignal,
    init: RequestInit,
    serverUrl: string,
  ) {
    requireOnline(permission);
    const response = await fetch(`${serverUrl}${path}`, {
      ...init,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', ...init.headers },
      signal: AbortSignal.any([permission.signal, signal, AbortSignal.timeout(8000)]),
    });
    requireOnline(permission);
    signal.throwIfAborted();
    return response;
  }

  private current(attempt: LoginAttempt): boolean {
    return (
      this.attempt === attempt &&
      !attempt.controller.signal.aborted &&
      !attempt.permission.signal.aborted &&
      getConnectivity().signal === attempt.permission.signal
    );
  }

  private finishAttempt(): void {
    const attempt = this.attempt;
    this.attempt = null;
    if (!attempt) return;
    clearTimeout(attempt.timeout);
    clearInterval(attempt.watch);
    attempt.controller.abort();
    attempt.popup.close();
  }

  private failAttempt(attempt: LoginAttempt, message: string): void {
    if (!this.current(attempt)) return;
    this.cancel();
    this.update('unavailable', null, message);
  }

  private accept(session: AccountSession, permission: NetworkPermission): void {
    const account = new AccountIdentity(session, permission);
    this.update('signed-in', account);
    const checkExpiry = () => {
      if (this.snapshot.account !== account) return;
      const remaining = account.expiresAt - Date.now();
      if (remaining <= 0) {
        account.revoke();
        forgetIfCurrent(account.sessionId);
        this.update('guest');
      } else this.expiry = setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
    };
    checkExpiry();
  }

  private update(
    status: AccountSnapshot['status'],
    account: AccountIdentity | null = null,
    error: string | null = null,
    tagChoice: GamerTagChoice | null = null,
  ): void {
    if (this.snapshot.account !== account) this.snapshot.account?.revoke();
    clearTimeout(this.expiry);
    this.snapshot = { status, account, error, tagChoice };
    for (const listener of this.listeners) listener();
  }
}

export const accountStore = new AccountStore(import.meta.env.VITE_AUTH_SERVER_URL ?? '');
