import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConnectivity, setConnectivity } from './connectivity';
import { resetShardWake, shardWaking, subscribeShardWake, wakeShard, WAKE_LIMIT_MS, type WakeRequest } from './shardWake';

const URL = 'https://s0-a.example';
const health = (state: string, ok = true) => ({ ok, json: async () => ({ ok: true, state }) });

beforeEach(() => setConnectivity('online', 'AdaGuest'));
afterEach(() => { resetShardWake(); setConnectivity('offline', ''); vi.useRealTimers(); });

/** A clock that only moves when a request or a pause says so. */
function clock() {
  let now = 0;
  return {
    now: () => now,
    advance: (ms: number) => { now += ms; },
    wait: async (ms: number) => { now += ms; },
  };
}

describe('waking a sleeping shard', () => {
  it('waits through a cold start and a process still taking its lease, then trusts it for a minute', async () => {
    const time = clock();
    const request = vi.fn<WakeRequest>()
      .mockImplementationOnce(async () => { time.advance(12_000); return health('warming'); })
      .mockImplementationOnce(async () => health('warming'))
      .mockImplementationOnce(async () => health('ready'))
      .mockResolvedValue(health('ready'));
    const options = { request, now: time.now, wait: time.wait };
    await wakeShard(URL, getConnectivity(), options);
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[0]).toEqual([`${URL}/health`, expect.objectContaining({ cache: 'no-store', credentials: 'omit' })]);

    time.advance(59_999);
    await wakeShard(URL, getConnectivity(), options);
    expect(request).toHaveBeenCalledTimes(3);
    time.advance(1);
    await wakeShard(URL, getConnectivity(), options);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('shares one wake between callers and treats any HTTP answer as awake', async () => {
    const time = clock();
    let answer: (value: ReturnType<typeof health>) => void = () => {};
    const request = vi.fn<WakeRequest>(() => new Promise((resolve) => { answer = resolve; }));
    const options = { request, now: time.now, wait: time.wait };
    const first = wakeShard(URL, getConnectivity(), options);
    const second = wakeShard(URL, getConnectivity(), options);
    expect(second).toBe(first);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    answer(health('standby', false));
    await first;
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('gives up on a stopped or unreachable app after repeated fast failures, and on the overall limit', async () => {
    const time = clock();
    const refused = vi.fn<WakeRequest>(async () => { throw new TypeError('Failed to fetch'); });
    await wakeShard(URL, getConnectivity(), { request: refused, now: time.now, wait: time.wait });
    expect(refused).toHaveBeenCalledTimes(3);

    const slow = vi.fn<WakeRequest>(async () => { time.advance(25_000); throw new DOMException('timed out', 'TimeoutError'); });
    await wakeShard('https://s0-b.example', getConnectivity(), { request: slow, now: time.now, wait: time.wait });
    expect(slow.mock.calls.length * 25_000).toBeGreaterThanOrEqual(WAKE_LIMIT_MS);
    expect(slow).toHaveBeenCalledTimes(3);

    // A failed wake is not remembered as awake, so the next caller tries again.
    await wakeShard(URL, getConnectivity(), { request: refused, now: time.now, wait: time.wait });
    expect(refused).toHaveBeenCalledTimes(6);
  });

  it('shows the notice only once a wake outlasts a quick check', async () => {
    vi.useFakeTimers();
    const changes = vi.fn();
    const unsubscribe = subscribeShardWake(changes);
    let answer: (value: ReturnType<typeof health>) => void = () => {};
    const pending = wakeShard(URL, getConnectivity(), { request: () => new Promise((resolve) => { answer = resolve; }) });
    await vi.advanceTimersByTimeAsync(999);
    expect(shardWaking()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(shardWaking()).toBe(true);
    answer(health('ready'));
    await pending;
    expect(shardWaking()).toBe(false);
    expect(changes).toHaveBeenCalledTimes(2);

    const quick = wakeShard('https://s1.example', getConnectivity(), { request: async () => health('ready') });
    await quick;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(changes).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('stops when the player goes Offline and never starts while Offline', async () => {
    const permission = getConnectivity();
    const request = vi.fn<WakeRequest>((_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const pending = wakeShard(URL, permission, { request });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    setConnectivity('offline', '');
    await pending;
    expect(request).toHaveBeenCalledTimes(1);
    expect(() => wakeShard(URL, permission, { request })).toThrow('Offline');
  });
});
