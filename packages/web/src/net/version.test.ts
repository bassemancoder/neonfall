import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net';
import { setConnectivity } from './connectivity';
import { AUTO_REFRESH_RETRY_MS, checkVersion, claimAutoRefresh, fetchSiteVersion, forceRefresh, VERSION_CHECK_INTERVAL_MS, versionTarget, watchVersion, type VersionCheck } from './version';

beforeEach(() => setConnectivity('online', 'AdaGuest'));
afterEach(() => setConnectivity('offline', ''));

it('does not even call an injected version lookup Offline', async () => {
  setConnectivity('offline', 'AdaGuest');
  const lookup = vi.fn();
  expect(await checkVersion('abc123', lookup)).toEqual({ state: 'offline' });
  expect(lookup).not.toHaveBeenCalled();
});

describe('comparing builds before playing online', () => {
  const server = (version: string, minProtocolVersion = NETWORK_PROTOCOL_VERSION, protocolVersion = NETWORK_PROTOCOL_VERSION) =>
    ({ version, minProtocolVersion, protocolVersion });
  const site = (version: string | null) => async () => version;

  it('passes when the page matches the site', async () => {
    await expect(checkVersion('abc123', async () => server('abc123'), site('abc123'))).resolves.toEqual({ state: 'ok' });
  });

  it('shows a non-blocking notice when the site serves a newer build', async () => {
    await expect(checkVersion('abc123', async () => server('def456', NETWORK_PROTOCOL_VERSION - 1), site('def456')))
      .resolves.toEqual({ state: 'update', client: 'abc123', latest: 'def456' });
  });

  it('stays quiet while the servers are newer but the site still serves this page', async () => {
    // Mid-deployment: refreshing would only load this same build again.
    await expect(checkVersion('abc123', async () => server('def456', NETWORK_PROTOCOL_VERSION - 1), site('abc123')))
      .resolves.toEqual({ state: 'ok' });
  });

  it('offers the refresh even when no server answers', async () => {
    await expect(checkVersion('abc123', async () => null, site('def456'))).resolves.toEqual({
      state: 'update', client: 'abc123', latest: 'def456',
    });
  });

  it('blocks when the client protocol is outside the server range, even if builds agree', async () => {
    await expect(checkVersion('abc123', async () => server('abc123', NETWORK_PROTOCOL_VERSION + 1,
      NETWORK_PROTOCOL_VERSION + 1), site('abc123'))).resolves.toEqual({
      state: 'stale', client: 'abc123', server: 'abc123',
    });
  });

  it('says nothing when neither the server nor the site can be reached', async () => {
    // Silence is not evidence of staleness, and blocking play on it would be wrong.
    await expect(checkVersion('abc123', async () => null, site(null))).resolves.toEqual({ state: 'ok' });
  });

  it('says nothing against a dev site, which carries no stamp', async () => {
    await expect(checkVersion('abc123', async () => server('dev'), site('dev'))).resolves.toEqual({ state: 'ok' });
  });

  it('says nothing from a dev page either', async () => {
    await expect(checkVersion('dev', async () => server('abc123'), site('abc123'))).resolves.toEqual({ state: 'ok' });
  });

  it('treats a dirty local build as a mismatch, because it is one', async () => {
    const result = await checkVersion('abc123-dirty', async () => server('abc123'), site('abc123'));
    expect(result.state).toBe('update');
  });

  it('does not let an unstamped build hide an incompatible protocol', async () => {
    const result = await checkVersion('dev', async () => server('', NETWORK_PROTOCOL_VERSION + 1,
      NETWORK_PROTOCOL_VERSION + 1), site(null));
    expect(result.state).toBe('stale');
  });
});

describe('reading the site version', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads version.json without the HTTP cache', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ version: 'abc123' })));
    vi.stubGlobal('fetch', fetch);
    await expect(fetchSiteVersion()).resolves.toBe('abc123');
    expect(fetch).toHaveBeenCalledWith('/version.json', expect.objectContaining({ cache: 'no-store' }));
  });

  it('reports nothing for a missing, malformed or failed reply', async () => {
    for (const reply of [
      async () => new Response('', { status: 404 }),
      async () => new Response('{"version": 7}'),
      async () => new Response('not json'),
      async () => { throw new TypeError('offline'); },
    ]) {
      vi.stubGlobal('fetch', vi.fn(reply));
      await expect(fetchSiteVersion()).resolves.toBeNull();
    }
  });

  it('never fetches Offline', async () => {
    setConnectivity('offline', 'AdaGuest');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(fetchSiteVersion()).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('watching for a new release', () => {
  const page = () => {
    const state = { visible: true, listeners: new Set<() => void>() };
    return {
      state,
      page: {
        visible: () => state.visible,
        onReturn: (listener: () => void) => { state.listeners.add(listener); return () => state.listeners.delete(listener); },
      },
      comeBack: () => { state.visible = true; for (const listener of state.listeners) listener(); },
    };
  };
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('checks on arrival, every five minutes while shown, and when the page returns', async () => {
    const fake = page();
    const check = vi.fn(async () => ({ state: 'ok' as const }));
    const stop = watchVersion('abc', vi.fn(), check, fake.page);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(VERSION_CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(2);
    fake.state.visible = false;
    await vi.advanceTimersByTimeAsync(VERSION_CHECK_INTERVAL_MS * 3);
    expect(check).toHaveBeenCalledTimes(2);
    fake.comeBack();
    await settle();
    expect(check).toHaveBeenCalledTimes(3);
    stop();
    fake.comeBack();
    await vi.advanceTimersByTimeAsync(VERSION_CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(3);
    expect(fake.state.listeners.size).toBe(0);
  });

  it('stops once a newer build is found, and never overlaps checks', async () => {
    const fake = page();
    let answer!: (result: VersionCheck) => void;
    const check = vi.fn(() => new Promise<VersionCheck>((resolve) => { answer = resolve; }));
    const onResult = vi.fn();
    watchVersion('abc', onResult, check, fake.page);
    fake.comeBack();
    expect(check).toHaveBeenCalledTimes(1);
    answer({ state: 'update', client: 'abc', latest: 'def' });
    await settle();
    expect(onResult).toHaveBeenCalledWith({ state: 'update', client: 'abc', latest: 'def' });
    fake.comeBack();
    await vi.advanceTimersByTimeAsync(VERSION_CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('drops a result that arrives after it stopped', async () => {
    let answer!: (result: VersionCheck) => void;
    const onResult = vi.fn();
    const stop = watchVersion('abc', onResult, () => new Promise((resolve) => { answer = resolve; }), page().page);
    stop();
    answer({ state: 'update', client: 'abc', latest: 'def' });
    await settle();
    expect(onResult).not.toHaveBeenCalled();
  });
});

describe('forcing a refresh', () => {
  it('drops the caches before reloading, since the worker would serve the old build', async () => {
    const order: string[] = [];
    const remove = vi.fn(async (key: string) => {
      order.push(`delete:${key}`);
      return true;
    });
    vi.stubGlobal('caches', {
      keys: async () => ['neonfall-v1', 'neonfall-assets'],
      delete: remove,
    });
    vi.stubGlobal('navigator', { serviceWorker: { getRegistrations: async () => [] } });

    await forceRefresh(() => order.push('reload'));

    expect(order).toEqual(['delete:neonfall-v1', 'delete:neonfall-assets', 'reload']);
    vi.unstubAllGlobals();
  });

  it('unregisters the worker', async () => {
    const unregister = vi.fn(async () => true);
    vi.stubGlobal('navigator', {
      serviceWorker: { getRegistrations: async () => [{ unregister }] },
    });
    vi.stubGlobal('caches', { keys: async () => [], delete: async () => true });

    await forceRefresh(() => {});

    expect(unregister).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('still reloads when the cache API refuses', async () => {
    const reload = vi.fn();
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistrations: async () => {
          throw new Error('blocked');
        },
      },
    });

    await forceRefresh(reload);

    expect(reload).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('automatic refresh', () => {
  function memoryStorage() {
    const values = new Map<string, string>();
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  }

  it('names the build a reload would be for, and nothing when the builds agree', () => {
    expect(versionTarget({ state: 'update', client: 'a', latest: 'b' })).toBe('update:b');
    expect(versionTarget({ state: 'stale', client: 'a', server: 'c' })).toBe('stale:c');
    for (const state of ['ok', 'offline', 'checking'] as const) expect(versionTarget({ state })).toBeNull();
  });

  it('reloads once per target, so a cache still serving the old build cannot loop', () => {
    const storage = memoryStorage();
    expect(claimAutoRefresh('update:b', 1_000, storage)).toBe(true);
    expect(claimAutoRefresh('update:b', 2_000, storage)).toBe(false);
    expect(claimAutoRefresh('update:b', 1_000 + AUTO_REFRESH_RETRY_MS - 1, storage)).toBe(false);
    // A later release is a new target, and the same one may be tried again once the window passes.
    expect(claimAutoRefresh('update:c', 3_000, storage)).toBe(true);
    expect(claimAutoRefresh('update:c', 3_000 + AUTO_REFRESH_RETRY_MS, storage)).toBe(true);
    // A clock that moved backwards cannot extend the guard forever.
    expect(claimAutoRefresh('update:c', 0, storage)).toBe(true);
  });

  it('never reloads by itself without working storage for its guard, but ignores a corrupt record', () => {
    expect(claimAutoRefresh('update:b', 1_000, null)).toBe(false);
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => {} };
    expect(claimAutoRefresh('update:b', 1_000, broken)).toBe(false);
    const corrupt = memoryStorage();
    corrupt.setItem('neonfall.autoRefresh', '{not json');
    expect(claimAutoRefresh('update:b', 1_000, corrupt)).toBe(true);
    expect(claimAutoRefresh('update:b', 2_000, corrupt)).toBe(false);
  });
});
