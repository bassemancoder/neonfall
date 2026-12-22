import { NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net';
import { isSupportedProtocolVersion } from '@neonfall/core/net/protocol';
import { fetchServerVersion, type ServerVersion } from './shards';
import { backendRequest, onlinePermission } from './connectivity';

/** What either side reports when it has no build stamp, as a dev server does. */
const UNSTAMPED = 'dev';

export type VersionCheck =
  | { state: 'offline' }
  | { state: 'checking' }
  /** Matched, or neither side could say otherwise. */
  | { state: 'ok' }
  /** The site now serves `latest`, so a refresh would load it. */
  | { state: 'update'; client: string; latest: string }
  | { state: 'stale'; client: string; server: string };

/** A phone's first request can spend well over a second on DNS and TLS alone. */
const SITE_VERSION_REQUEST_MS = 4_000;

/**
 * The build the site itself serves now, read from the `version.json` published beside the page.
 * Shards deploy before the site, so their build says nothing about what a refresh would load.
 */
export async function fetchSiteVersion(): Promise<string | null> {
  const permission = onlinePermission();
  if (!permission) return null;
  try {
    return await backendRequest(permission, async (signal) => {
      const response = await fetch('/version.json', {
        cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(SITE_VERSION_REQUEST_MS)]),
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      const version = typeof body === 'object' && body !== null ? (body as { version?: unknown }).version : undefined;
      return typeof version === 'string' && /^[\w.-]{1,64}$/.test(version) ? version : null;
    });
  } catch {
    return null;
  }
}

/**
 * Only meaningful online. The shard's protocol range decides whether play is safe; the notice
 * that a newer build exists compares against the site, so it appears only once refreshing helps.
 */
export async function checkVersion(
  client: string,
  fetchVersion: () => Promise<ServerVersion | null> = () => fetchServerVersion({ includeProtocolRange: true }),
  fetchSite: () => Promise<string | null> = fetchSiteVersion,
): Promise<VersionCheck> {
  const permission = onlinePermission();
  if (!permission) return { state: 'offline' };
  const [server, site] = await Promise.all([fetchVersion(), fetchSite()]);
  if (permission.signal.aborted) return { state: 'offline' };
  // An unreachable server says nothing about staleness, so it never blocks play.
  if (server && !isSupportedProtocolVersion(NETWORK_PROTOCOL_VERSION, server.minProtocolVersion, server.protocolVersion)) {
    return { state: 'stale', client, server: server.version };
  }
  if (!site || site === UNSTAMPED || !client || client === UNSTAMPED || site === client) return { state: 'ok' };
  return { state: 'update', client, latest: site };
}

export const VERSION_CHECK_INTERVAL_MS = 5 * 60_000;

export interface VersionWatchPage {
  visible: () => boolean;
  /** Calls back whenever the page may have been away: shown again, restored or back online. */
  onReturn: (listener: () => void) => () => void;
}

const browserPage: VersionWatchPage = {
  visible: () => document.visibilityState === 'visible',
  onReturn: (listener) => {
    const shown = () => { if (document.visibilityState === 'visible') listener(); };
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('pageshow', listener);
    window.addEventListener('online', listener);
    return () => {
      document.removeEventListener('visibilitychange', shown);
      window.removeEventListener('pageshow', listener);
      window.removeEventListener('online', listener);
    };
  },
};

/**
 * Checks now, whenever the page returns, and every five minutes while it is shown. An installed
 * app resumed from the background never remounts, so an arrival-only check would miss a release.
 * Stops once a newer build is found: nothing changes until the player reloads.
 */
export function watchVersion(
  client: string,
  onResult: (result: VersionCheck) => void,
  check: (client: string) => Promise<VersionCheck> = checkVersion,
  page: VersionWatchPage = browserPage,
): () => void {
  let stopped = false;
  let running = false;
  const stop = () => {
    stopped = true;
    clearInterval(interval);
    unsubscribe();
  };
  const run = () => {
    if (stopped || running || !page.visible()) return;
    running = true;
    void check(client).then((result) => {
      running = false;
      if (stopped) return;
      onResult(result);
      if (result.state === 'update' || result.state === 'stale') stop();
    }, () => { running = false; });
  };
  const interval = setInterval(run, VERSION_CHECK_INTERVAL_MS);
  const unsubscribe = page.onReturn(run);
  run();
  return stop;
}

/**
 * Drops the service worker and every cache before reloading. A plain reload is not enough:
 * the worker serves the old build from cache and would simply hand it back.
 */
export async function forceRefresh(reload: () => void = () => window.location.reload()): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
    }
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    // A blocked cache API is no reason to leave the player stuck on the old build.
  }
  reload();
}

/** Session storage only: the tab that reloaded is the one that must not reload again. */
const AUTO_REFRESH_KEY = 'neonfall.autoRefresh';
/** After this long the same target may be tried once more, in case the first reload met a CDN still rolling out. */
export const AUTO_REFRESH_RETRY_MS = 10 * 60_000;

/** What an automatic reload would be for, or null when nothing newer was found. */
export function versionTarget(result: VersionCheck): string | null {
  if (result.state === 'update') return `update:${result.latest}`;
  if (result.state === 'stale') return `stale:${result.server}`;
  return null;
}

/**
 * Claims the one automatic reload this tab gets for a target. False when it already reloaded for it
 * recently: a cache or CDN still serving the old build would otherwise reload the page forever.
 * Without session storage there is no such guard, so the player refreshes by hand instead.
 */
export function claimAutoRefresh(target: string, now = Date.now(), storage: Pick<Storage, 'getItem' | 'setItem'> | null = sessionStorageOrNull()): boolean {
  if (!storage) return false;
  try {
    const previous = readAutoRefresh(storage.getItem(AUTO_REFRESH_KEY));
    if (previous?.target === target && typeof previous.at === 'number' && now - previous.at >= 0 &&
      now - previous.at < AUTO_REFRESH_RETRY_MS) return false;
    storage.setItem(AUTO_REFRESH_KEY, JSON.stringify({ target, at: now }));
    return true;
  } catch {
    return false;
  }
}

function readAutoRefresh(raw: string | null): { target?: unknown; at?: unknown } | null {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    return typeof value === 'object' && value !== null ? value : null;
  } catch {
    return null;
  }
}

function sessionStorageOrNull(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}
