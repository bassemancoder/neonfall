import { afterEach, describe, expect, it, vi } from 'vitest';
import { COSMOS_ATTEMPT_MS, cosmosAttempt, isTransientCosmosError, retryCosmos } from './cosmosRetry';

afterEach(() => { vi.useRealTimers(); });

const timeout = () => Object.assign(new Error('Timeout Error! Request took more than 5000 ms'), { code: 'TimeoutError' });

describe('Cosmos retries', () => {
  it('treats timeouts, aborts, dropped connections and 5xx as transient, and nothing a retry cannot fix', () => {
    for (const error of [timeout(), Object.assign(new Error('aborted'), { name: 'AbortError' }), { code: 'ECONNRESET' },
      { code: 503 }, { code: 408 }, { statusCode: 500 }]) expect(isTransientCosmosError(error)).toBe(true);
    for (const error of [{ code: 404 }, { code: 409 }, { code: 412 }, { code: 429 }, { code: 400 }, new Error('bad'), null, 'x']) {
      expect(isTransientCosmosError(error)).toBe(false);
    }
  });

  it('aborts an attempt that outlives its 5 seconds', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const pending = cosmosAttempt(({ abortSignal }) => {
      signal = abortSignal;
      return new Promise((_, reject) => abortSignal.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    });
    const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(COSMOS_ATTEMPT_MS - 1);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
  });

  it('retries a transient failure with a fresh signal and returns the first success', async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const signals: AbortSignal[] = [];
    const operation = vi.fn(async ({ abortSignal }: { abortSignal: AbortSignal }) => {
      signals.push(abortSignal);
      if (signals.length < 3) throw timeout();
      return 'ok';
    });
    expect(await retryCosmos(operation, { sleep, random: () => 0 })).toBe('ok');
    expect(operation).toHaveBeenCalledTimes(3);
    expect(new Set(signals).size).toBe(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([50, 100]);
  });

  it('gives up after the attempt limit and never retries a permanent error', async () => {
    const sleep = vi.fn(async () => {});
    const failing = vi.fn(async () => { throw timeout(); });
    await expect(retryCosmos(failing, { attempts: 6, sleep })).rejects.toMatchObject({ code: 'TimeoutError' });
    expect(failing).toHaveBeenCalledTimes(6);
    const conflict = vi.fn(async () => { throw { code: 412 }; });
    await expect(retryCosmos(conflict, { sleep })).rejects.toEqual({ code: 412 });
    expect(conflict).toHaveBeenCalledTimes(1);
  });

  it('stops before an attempt that could not finish by the deadline', async () => {
    let now = 0;
    const failing = vi.fn(async () => { now += COSMOS_ATTEMPT_MS; throw timeout(); });
    await expect(retryCosmos(failing, {
      attempts: 6, deadline: 12_000, now: () => now, sleep: async (ms) => { now += ms; }, random: () => 0,
    })).rejects.toMatchObject({ code: 'TimeoutError' });
    // 0-5 s, then 5.05-10.05 s; a third would end after 12 s.
    expect(failing).toHaveBeenCalledTimes(2);
  });
});
