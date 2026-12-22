import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { captureLogs } from '../log';
import { TrafficCounters } from '../traffic';
import { hostLabel, probeLabel, routeLabel, trackRequest } from './accessLog';

function exchange(method: string, url: string, status: number, durationMs: number, finished = true, host = 's0-a.example.org') {
  const counters = new TrafficCounters();
  const response = Object.assign(new EventEmitter(), { statusCode: status, writableFinished: finished });
  let clock = 0;
  trackRequest({ method, url, headers: { host } } as IncomingMessage, response as unknown as ServerResponse, () => clock, counters);
  clock = durationMs;
  response.emit('close');
  return counters.drain();
}

describe('access log', () => {
  let restore: (() => void) | undefined;
  afterEach(() => restore?.());

  it('labels only known routes and never keeps the query or unknown paths', () => {
    expect(routeLabel('/leaderboard?mode=marathon&scope=solo')).toBe('/leaderboard');
    expect(routeLabel('/internal/handover/prepare')).toBe('/internal/handover/prepare');
    expect(routeLabel('/wp-admin/../secret?token=abc')).toBe('unmatched');
    expect(routeLabel('http://[')).toBe('invalid');
  });

  it('writes failures, writes and slow reads, and only counts the rest', () => {
    const capture = captureLogs();
    restore = capture.restore;
    expect(exchange('GET', '/leaderboard?mode=sprint', 200, 20)).toEqual({ 'http /leaderboard 200': 1 });
    exchange('GET', '/health', 200, 5_000);
    exchange('OPTIONS', '/scores', 204, 1);
    expect(capture.records).toEqual([]);

    exchange('POST', '/account/scores', 201, 40);
    exchange('GET', '/leaderboard', 429, 1);
    exchange('GET', '/leaderboard', 200, 1_500);
    exchange('GET', '/daily', 503, 3);
    expect(exchange('GET', '/leaderboard/replay', 200, 10, false)).toEqual({ 'http /leaderboard/replay aborted': 1 });
    expect(capture.records.map(({ level, route, status, durationMs, aborted }) => ({ level, route, status, durationMs, aborted }))).toEqual([
      { level: 'info', route: '/account/scores', status: 201, durationMs: 40, aborted: undefined },
      { level: 'info', route: '/leaderboard', status: 429, durationMs: 1, aborted: undefined },
      { level: 'info', route: '/leaderboard', status: 200, durationMs: 1_500, aborted: undefined },
      { level: 'warn', route: '/daily', status: 503, durationMs: 3, aborted: undefined },
      { level: 'info', route: '/leaderboard/replay', status: 200, durationMs: 10, aborted: true },
    ]);
    expect(JSON.stringify(capture.records)).not.toContain('mode=');
  });

  it('labels the address and path class of unknown requests without keeping either', () => {
    expect(hostLabel('s0-a.neonfall.example.com')).toBe('customDomain');
    expect(hostLabel('neonfall-s0-a.example-0a1b2c3d.canadacentral.azurecontainerapps.io:443')).toBe('azureDefault');
    expect(hostLabel('NEONFALL-S0-A.X.CANADACENTRAL.AZURECONTAINERAPPS.IO.')).toBe('azureDefault');
    expect(hostLabel('20.48.1.7:80')).toBe('ip');
    expect(hostLabel('[2603:1030::5]:443')).toBe('ip');
    expect(hostLabel(undefined)).toBe('missing');
    expect(hostLabel('evil.org/<script>')).toBe('invalid');
    expect(hostLabel(`${'a'.repeat(250)}.org`)).toBe('invalid');
    expect(probeLabel('/?x=1')).toBe('root');
    expect(probeLabel('/app/.env')).toBe('dotfile');
    expect(probeLabel('/.git/config')).toBe('dotfile');
    expect(probeLabel('/wp-login.PHP?redirect=/')).toBe('script');
    expect(probeLabel('/api/v1/token')).toBe('other');
    expect(probeLabel('http://[')).toBe('invalid');

    const capture = captureLogs();
    restore = capture.restore;
    exchange('POST', '/wp-login.php?user=admin', 404, 1, true, 'x.azurecontainerapps.io');
    exchange('POST', '/account/scores', 201, 40);
    expect(capture.records.map(({ route, host, probe }) => ({ route, host, probe }))).toEqual([
      { route: 'unmatched', host: 'azureDefault', probe: 'script' },
      { route: '/account/scores', host: undefined, probe: undefined },
    ]);
    expect(JSON.stringify(capture.records)).not.toMatch(/wp-login|admin|azurecontainerapps|example/);
  });
});
