import type { IncomingMessage, ServerResponse } from 'node:http';
import { log } from '../log';
import { traffic, type TrafficCounters } from '../traffic';

const SLOW_MS = 1_000;

const ROUTES = new Set([
  '/health', '/rooms', '/rooms/public', '/rooms/resume-status', '/daily', '/daily/replay', '/daily/leaderboard',
  '/leaderboard', '/leaderboard/replay', '/account/leaderboard', '/account/daily/leaderboard', '/account/run-tickets',
  '/scores', '/account/scores', '/account/scores/verification', '/daily/scores', '/account/daily/scores', '/account/delete',
  '/tournaments', '/tournaments/view', '/tournaments/ranking', '/tournaments/replay', '/account/tournaments/ranking', '/account/tournaments/me',
  '/account/tournaments/register', '/account/tournaments/unregister',
  '/parties', '/parties/join', '/parties/poll', '/parties/command', '/parties/leave',
  '/internal/handover/begin', '/internal/handover/prepare', '/internal/handover/release',
  '/internal/handover/complete', '/internal/handover/abort',
  '/auth/session', '/auth/logout', '/auth/google/start', '/auth/google/exchange', '/auth/google/complete',
  '/auth/google/cancel', '/auth/google/gamer-tag', '/auth/google/callback',
]);

/** A fixed label, so raw paths, query strings and anything attacker-chosen never reach logs. */
export function routeLabel(target: string | undefined): string {
  let pathname: string;
  try {
    pathname = new URL(target ?? '/', 'http://localhost').pathname;
  } catch {
    return 'invalid';
  }
  return ROUTES.has(pathname) ? pathname : 'unmatched';
}

const AZURE_DEFAULT_SUFFIX = '.azurecontainerapps.io';
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Which address an unknown request used, as a fixed label: Container Apps routes only the app's
 * custom domain and its default *.azurecontainerapps.io name, which tells whether hiding the
 * custom hostnames from certificate logs would stop scanners waking a sleeping shard.
 */
export function hostLabel(host: string | undefined): string {
  if (!host) return 'missing';
  const name = host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (/^\[[0-9a-f:.]+\]$/.test(name) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) return 'ip';
  if (name.length > 253 || !HOSTNAME.test(name)) return 'invalid';
  return name.endsWith(AZURE_DEFAULT_SUFFIX) ? 'azureDefault' : 'customDomain';
}

/** A coarse, fixed class of an unknown path, so scanner probes are recognisable without logging the path. */
export function probeLabel(target: string | undefined): string {
  let pathname: string;
  try {
    pathname = new URL(target ?? '/', 'http://localhost').pathname.toLowerCase();
  } catch {
    return 'invalid';
  }
  if (pathname === '/') return 'root';
  if (pathname.split('/').some((segment) => segment.startsWith('.') && segment.length > 1)) return 'dotfile';
  if (/\.(?:php|aspx?|jsp|cgi|pl)$/.test(pathname)) return 'script';
  return 'other';
}

/**
 * One line for failures, slow requests and writes; everything else only feeds the minute
 * summary. Health probes and preflights are counted but never written.
 */
export function trackRequest(
  request: IncomingMessage,
  response: ServerResponse,
  now: () => number = () => performance.now(),
  counters: TrafficCounters = traffic,
): void {
  const started = now();
  const method = request.method ?? 'UNKNOWN';
  const route = routeLabel(request.url);
  response.once('close', () => {
    const durationMs = Math.round(now() - started);
    const aborted = !response.writableFinished;
    const status = response.statusCode;
    counters.add(`http ${route} ${aborted ? 'aborted' : status}`);
    if (method === 'OPTIONS' || route === '/health') return;
    // Party polls are reads sent as POST (about one a second per member); only problems are worth a line.
    const write = method === 'POST' && route !== '/parties/poll';
    if (!aborted && status < 400 && !write && durationMs < SLOW_MS) return;
    const unknown = route === 'unmatched' || route === 'invalid';
    const fields = {
      method, route, status, durationMs, ...(aborted ? { aborted } : {}),
      ...(unknown ? { host: hostLabel(request.headers.host), probe: probeLabel(request.url) } : {}),
    };
    if (status >= 500) log.warn('httpRequest', fields);
    else log.info('httpRequest', fields);
  });
}
