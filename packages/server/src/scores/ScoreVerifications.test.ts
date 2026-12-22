import { describe, expect, it, vi } from 'vitest';
import type { SubmitResult } from '@neonfall/core/net';
import { ScoreVerifications, type ScoreVerificationsOptions } from './ScoreVerifications';

function registry(overrides: Partial<ScoreVerificationsOptions> = {}) {
  let now = 0;
  let next = 0;
  const verifications = new ScoreVerifications({
    now: () => now, replyAfterMs: 0, pollAfterMs: 1_500, keepMs: 1_000, maxJobs: 4,
    failure: () => ({ accepted: false, rank: null, reason: 'busy', code: 'SCORE_STORE_UNAVAILABLE', retryAfterMs: 5_000 }),
    id: () => `job${String(++next).padStart(19, '0')}`,
    ...overrides,
  });
  return { verifications, advance: (milliseconds: number) => { now += milliseconds; } };
}

function held() {
  let resolve: (result: SubmitResult) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const work = new Promise<SubmitResult>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { work, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('background score verifications', () => {
  it('answers directly when the work settles before the reply deadline', async () => {
    const { verifications } = registry({ replyAfterMs: 1_000 });
    expect(await verifications.reply('acct:a', Promise.resolve({ accepted: false, rank: null, reason: 'notBetter' })))
      .toEqual({ pending: false, result: { accepted: false, rank: null, reason: 'notBetter' } });
    expect(verifications.size).toBe(0);
  });

  it('lets an early failure reach the caller instead of hiding it in a job', async () => {
    const { verifications } = registry({ replyAfterMs: 1_000 });
    await expect(verifications.reply('acct:a', Promise.reject(new Error('store down')))).rejects.toThrow('store down');
    expect(verifications.size).toBe(0);
  });

  it('turns slow work into an owner-bound job that later reports its result', async () => {
    const { verifications } = registry();
    const job = held();
    const reply = await verifications.reply('acct:a', job.work);
    expect(reply).toEqual({ pending: true, result: {
      accepted: false, rank: null, verification: { id: 'job0000000000000000001', pollAfterMs: 1_500 },
    } });
    expect(verifications.status('acct:a', 'job0000000000000000001')).toEqual(reply.result);
    expect(verifications.status('acct:b', 'job0000000000000000001')).toBeNull();
    job.resolve({ accepted: true, rank: 7 });
    await flush();
    expect(verifications.status('acct:a', 'job0000000000000000001')).toEqual({ accepted: true, rank: 7 });
  });

  it('maps failures after the reply and forgets finished jobs after keepMs', async () => {
    const { verifications, advance } = registry();
    const job = held();
    await verifications.reply('acct:a', job.work);
    advance(10_000);
    expect(verifications.size).toBe(1);
    job.reject(new Error('store down'));
    await flush();
    expect(verifications.status('acct:a', 'job0000000000000000001')).toMatchObject({ code: 'SCORE_STORE_UNAVAILABLE' });
    advance(999);
    expect(verifications.status('acct:a', 'job0000000000000000001')).not.toBeNull();
    advance(1);
    expect(verifications.status('acct:a', 'job0000000000000000001')).toBeNull();
  });

  it('waits for the work itself rather than refusing it when every job slot is taken', async () => {
    const { verifications } = registry({ maxJobs: 1 });
    await verifications.reply('acct:a', held().work);
    const late = held();
    const reply = verifications.reply('acct:b', late.work);
    await flush();
    late.resolve({ accepted: true, rank: 1 });
    expect(await reply).toEqual({ pending: false, result: { accepted: true, rank: 1 } });
    expect(verifications.size).toBe(1);
  });

  it('never reuses a live id and refuses malformed generated ids', async () => {
    const ids = ['job0000000000000000001', 'job0000000000000000001', 'job0000000000000000002'];
    const { verifications } = registry({ id: vi.fn(() => ids.shift()!) });
    await verifications.reply('acct:a', held().work);
    expect((await verifications.reply('acct:a', held().work)).result.verification?.id).toBe('job0000000000000000002');
    const broken = registry({ id: () => 'bad id' }).verifications;
    await expect(broken.reply('acct:a', held().work)).rejects.toThrow('Invalid verification id');
  });
});
