import { requireOnline, type NetworkPermission } from './connectivity';

/**
 * Shards marked `sleeps` in the shard map run with no replica while nobody plays. The first request
 * starts one, and Container Apps holds that request until the replica answers, so a wake uses one long
 * request rather than the short deadlines of ordinary calls, which would fail during a cold start.
 */
export const WAKE_REQUEST_MS = 30_000;
/** The longest a caller waits for a sleeping shard before trying it anyway. */
export const WAKE_LIMIT_MS = 60_000;
/** A process still taking its lease answers `warming`; it becomes ready within a few seconds. */
const WAKE_POLL_MS = 500;
/** A shard confirmed this recently is awake: it only sleeps after minutes without requests. */
const WAKE_FRESH_MS = 60_000;
/** Checks of an awake shard finish quickly and never flash the notice. */
const WAKE_NOTICE_MS = 1_000;
/** A stopped app or a broken address fails fast every time; only a starting one holds the request. */
const FAST_FAILURE_MS = 2_000;
const FAST_FAILURES = 3;

interface WakeResponse { ok: boolean; json: () => Promise<unknown> }
export type WakeRequest = (url: string, init: RequestInit) => Promise<WakeResponse>;

export interface WakeOptions {
  request?: WakeRequest;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface WakeEntry { permission: NetworkPermission; promise: Promise<void> | null; awakeAt: number }

const entries = new Map<string, WakeEntry>();
const listeners = new Set<() => void>();
let noticed = 0;

function notify(): void {
  for (const listener of listeners) listener();
}

/** True while some wake has taken longer than a quick check, for the "Waking the server…" notice. */
export function shardWaking(): boolean {
  return noticed > 0;
}

export function subscribeShardWake(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test helper: forgets every wake. */
export function resetShardWake(): void {
  entries.clear();
  noticed = 0;
  notify();
}

const defaultWait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  }
  signal.addEventListener('abort', done, { once: true });
});

/**
 * Resolves once the shard's process answers and is past taking its lease, or after WAKE_LIMIT_MS.
 * It never rejects for an unreachable shard: callers then try it and report their usual errors.
 */
export function wakeShard(url: string, permission: NetworkPermission, options: WakeOptions = {}): Promise<void> {
  requireOnline(permission);
  const now = options.now ?? Date.now;
  const entry = entries.get(url);
  if (entry?.permission.signal === permission.signal) {
    if (entry.promise) return entry.promise;
    if (now() - entry.awakeAt < WAKE_FRESH_MS) return Promise.resolve();
  }
  const next: WakeEntry = { permission, promise: null, awakeAt: 0 };
  let shown = false;
  const notice = setTimeout(() => { shown = true; noticed += 1; notify(); }, WAKE_NOTICE_MS);
  next.promise = wakeUntilReady(url, permission, options, now).then((awake) => {
    if (awake) next.awakeAt = now();
  }).finally(() => {
    clearTimeout(notice);
    next.promise = null;
    if (shown) { noticed -= 1; notify(); }
  });
  entries.set(url, next);
  return next.promise;
}

async function wakeUntilReady(url: string, permission: NetworkPermission, options: WakeOptions, now: () => number): Promise<boolean> {
  const request = options.request ?? ((target, init) => fetch(target, init));
  const wait = options.wait ?? defaultWait;
  const deadline = now() + WAKE_LIMIT_MS;
  let fastFailures = 0;
  while (!permission.signal.aborted && now() < deadline) {
    const startedAt = now();
    try {
      const signal = AbortSignal.any([permission.signal, AbortSignal.timeout(Math.min(WAKE_REQUEST_MS, deadline - startedAt))]);
      const response = await request(`${url}/health`, { cache: 'no-store', credentials: 'omit', signal });
      // Any HTTP answer means the platform is up; only a process still taking its lease is worth waiting for.
      if (!response.ok) return true;
      const body: unknown = await response.json().catch(() => null);
      if (typeof body !== 'object' || body === null || (body as { state?: unknown }).state !== 'warming') return true;
      fastFailures = 0;
    } catch {
      if (permission.signal.aborted) return false;
      fastFailures = now() - startedAt < FAST_FAILURE_MS ? fastFailures + 1 : 0;
      if (fastFailures >= FAST_FAILURES) return false;
    }
    await wait(WAKE_POLL_MS, permission.signal);
  }
  return false;
}
