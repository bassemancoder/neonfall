import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { WorkerOptions } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localMatchConfig, Match, MatchReplayRecorder, soloMatchConfig, type MatchReplayFrame } from '@neonfall/core/game';
import { BotDirector } from '@neonfall/core/bot';
import { DAILY_RULES_VERSION, dailyMatchRequest, type DailyChallenge } from '@neonfall/core/net';
import { verificationBudgetMs, verifierWarmUpRun, verifyCanonicalRun, VERIFY_BUDGET_CEILING_MS, VERIFY_BUDGET_FLOOR_MS } from './verify';
import { VerifierCrashed, WorkerVerifier, type VerifyWorkerHandle, type VerifyWorkerReply, type VerifyWorkerRequest } from './WorkerVerifier';

interface HumanFixture {
  challenge: DailyChallenge;
  softDropMultiplier: number;
  rotationMode: 'srs' | 'stable';
  totalTicks: number;
  frames: MatchReplayFrame[];
  expected: { score: number; lines: number; level: number; elapsedTicks: number; piecesPlaced: number };
}

/** A real human touch Daily Marathon, seed and inputs only, recorded under Daily rules v1. */
const human = JSON.parse(readFileSync(new URL('./__fixtures__/human-daily-marathon.json', import.meta.url), 'utf8')) as HumanFixture;
const humanConfig = localMatchConfig({
  ...dailyMatchRequest({ ...human.challenge, rulesVersion: DAILY_RULES_VERSION }),
  gameConfig: { softDropMultiplier: human.softDropMultiplier, rotationMode: human.rotationMode },
});
// The v1 inputs diverge under the lowest-row lock reset; `human.expected` keeps the original v1 outcome.
const HUMAN_RUN_UNDER_CURRENT_RULES = { score: 44680, lines: 66, level: 7, elapsedTicks: 20111, piecesPlaced: 195 };

afterEach(() => { vi.useRealTimers(); });

/** A short real run, so the worker and the inline verifier can be compared on the same input. */
function botRun(ticks: number) {
  const config = soloMatchConfig({ gameMode: 'marathon', seed: 4242 });
  config.boards[0]!.players[0]!.bot = { difficulty: 'hard' };
  const match = new Match(config);
  const recorder = new MatchReplayRecorder(config, ticks);
  match.setRecorder(recorder);
  const bots = new BotDirector(config);
  let snapshot = match.snapshot();
  while (!snapshot.finished && snapshot.tick < ticks) {
    for (const input of bots.observe(snapshot)) match.enqueue(input.playerId, input.actions);
    snapshot = match.advance().snapshot;
  }
  const replay = recorder.finish(snapshot.tick);
  const canonical = soloMatchConfig({ gameMode: 'marathon', seed: 4242 });
  return { config: canonical, submission: { frames: replay.frames, totalTicks: replay.totalTicks } };
}

class FakeWorker extends EventEmitter implements VerifyWorkerHandle {
  readonly posted: VerifyWorkerRequest[] = [];
  terminated = false;
  postMessage(message: VerifyWorkerRequest): void { this.posted.push(message); }
  reply(message: VerifyWorkerReply): void { this.emit('message', message); }
  async terminate(): Promise<number> { this.terminated = true; this.emit('exit', 1); return 1; }
  unref(): void {}
}

function fakeVerifier(graceMs = 5, extra: Partial<ConstructorParameters<typeof WorkerVerifier>[0]> = {}) {
  const workers: FakeWorker[] = [];
  const verifier = new WorkerVerifier({
    entry: 'unused', budgetMs: () => 10, graceMs,
    createWorker: (_entry: string | URL, _options: WorkerOptions) => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    ...extra,
  });
  return { verifier, workers };
}

const config = soloMatchConfig({ gameMode: 'marathon', seed: 1 });
const input = { frames: [], totalTicks: 600 };

describe('verification budget', () => {
  it('keeps the old floor for short runs and grows with the run up to a ceiling', () => {
    expect(verificationBudgetMs(0)).toBe(VERIFY_BUDGET_FLOOR_MS);
    expect(verificationBudgetMs(7_200)).toBe(VERIFY_BUDGET_FLOOR_MS);
    expect(verificationBudgetMs(31_135)).toBe(7_784);
    expect(verificationBudgetMs(216_000)).toBe(54_000);
    expect(verificationBudgetMs(10_000_000)).toBe(VERIFY_BUDGET_CEILING_MS);
  });
});

describe('worker-thread verifier', () => {
  it('reproduces a real human Daily Marathon exactly, inline and in the worker on its CPU clock', async () => {
    const inline = await verifyCanonicalRun(humanConfig, human, { budgetMs: 60_000, now: () => performance.now() }, true);
    expect(inline).toMatchObject({ ok: true, finished: true, run: HUMAN_RUN_UNDER_CURRENT_RULES });
    const verifier = new WorkerVerifier({
      entry: new URL('./verifyWorker.ts', import.meta.url),
      budgetMs: verificationBudgetMs,
      workerOptions: { execArgv: ['--import', 'tsx'] },
    });
    try {
      expect(await verifier.verify(humanConfig, human, true)).toEqual(inline);
    } finally {
      await verifier.dispose();
    }
  }, 60_000);

  it('warm-up is a short scripted solo run that replays without bots or randomness', async () => {
    const run = verifierWarmUpRun();
    expect(run.totalTicks).toBe(1_200);
    expect(run.config.matchMode).toBe('solo');
    const first = await verifyCanonicalRun(run.config, run, { budgetMs: 60_000, now: () => performance.now() }, false);
    const second = await verifyCanonicalRun(run.config, run, { budgetMs: 60_000, now: () => performance.now() }, false);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
  });

  it('refuses a config without the scoring pilot before replaying, rather than reporting zero clears', async () => {
    const missing = soloMatchConfig({ gameMode: 'marathon', seed: 1 });
    missing.boards[0]!.players[0]!.id = 'p9';
    const now = vi.fn(() => 0);
    expect(await verifyCanonicalRun(missing, input, { budgetMs: 60_000, now }, false))
      .toEqual({ ok: false, code: 'SCORE_REPLAY_INVALID' });
    expect(now).not.toHaveBeenCalled();
  });

  it('replays a real run in a worker thread exactly as the inline verifier does', async () => {
    const { config: canonical, submission } = botRun(1_800);
    const verifier = new WorkerVerifier({
      entry: new URL('./verifyWorker.ts', import.meta.url),
      budgetMs: verificationBudgetMs,
      workerOptions: { execArgv: ['--import', 'tsx'] },
    });
    try {
      const inline = await verifyCanonicalRun(canonical, submission, { budgetMs: 60_000, now: () => performance.now() }, false);
      expect(inline.ok).toBe(true);
      expect(await verifier.verify(canonical, submission, false)).toEqual(inline);
      expect(await verifier.verify(canonical, submission, false)).toEqual(inline);
    } finally {
      await verifier.dispose();
    }
  }, 60_000);

  it('passes the run, its scaled budget and the finish rule to one long-lived worker', async () => {
    const { verifier, workers } = fakeVerifier();
    const first = verifier.verify(config, input, true);
    workers[0]!.reply({ id: 1, result: { ok: false, code: 'SCORE_REPLAY_UNFINISHED' } });
    expect(await first).toEqual({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });
    const second = verifier.verify(config, input, false);
    workers[0]!.reply({ id: 2, result: { ok: false, code: 'SCORE_REPLAY_INVALID' } });
    await second;
    expect(workers).toHaveLength(1);
    expect(workers[0]!.posted.map(({ id, requireFinished, budgetMs, totalTicks }) => ({ id, requireFinished, budgetMs, totalTicks })))
      .toEqual([{ id: 1, requireFinished: true, budgetMs: 10, totalTicks: 600 }, { id: 2, requireFinished: false, budgetMs: 10, totalTicks: 600 }]);
  });

  it('times out a stuck worker and replaces it for the next run', async () => {
    const { verifier, workers } = fakeVerifier();
    expect(await verifier.verify(config, input, true)).toEqual({ ok: false, code: 'SCORE_VERIFY_TIMEOUT' });
    expect(workers[0]!.terminated).toBe(true);
    const next = verifier.verify(config, input, true);
    expect(workers).toHaveLength(2);
    // A late reply or exit from the replaced worker must not settle the new job.
    workers[0]!.reply({ id: 2, result: { ok: false, code: 'SCORE_REPLAY_INVALID' } });
    workers[0]!.emit('exit', 0);
    workers[1]!.reply({ id: 2, result: { ok: false, code: 'SCORE_REPLAY_UNFINISHED' } });
    expect(await next).toEqual({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });
  });

  it('fails pending runs when the worker crashes, then starts a fresh one', async () => {
    const { verifier, workers } = fakeVerifier(60_000);
    const pending = verifier.verify(config, input, true);
    workers[0]!.emit('error', new TypeError('boom'));
    await expect(pending).rejects.toBeInstanceOf(VerifierCrashed);
    const reported = verifier.verify(config, input, true);
    workers[1]!.reply({ id: 2, error: 'RangeError' });
    await expect(reported).rejects.toThrow('RangeError');
    await verifier.dispose();
    await expect(verifier.verify(config, input, true)).rejects.toBeInstanceOf(VerifierCrashed);
  });

  it('starts and warms the worker before the first upload, then keeps an idle worker warm', async () => {
    vi.useFakeTimers();
    const warmUp = vi.fn(() => ({ config, frames: [], totalTicks: 120 }));
    const { verifier, workers } = fakeVerifier(60_000, { warmUp, keepWarmMs: 1_000 });
    verifier.start();
    verifier.start();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.posted.map(({ totalTicks, requireFinished }) => ({ totalTicks, requireFinished })))
      .toEqual([{ totalTicks: 120, requireFinished: false }]);
    vi.advanceTimersByTime(1_000);
    expect(workers[0]!.posted).toHaveLength(2);
    expect(warmUp).toHaveBeenCalledTimes(1);

    // A real run in progress needs no warming, and a warm-up reply settles nothing.
    const real = verifier.verify(config, input, true);
    vi.advanceTimersByTime(1_000);
    expect(workers[0]!.posted).toHaveLength(3);
    workers[0]!.reply({ id: 1, result: { ok: false, code: 'SCORE_REPLAY_INVALID' } });
    workers[0]!.reply({ id: 3, result: { ok: false, code: 'SCORE_REPLAY_UNFINISHED' } });
    await expect(real).resolves.toEqual({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });

    await verifier.dispose();
    vi.advanceTimersByTime(5_000);
    expect(workers[0]!.posted).toHaveLength(3);
  });

  it('waits for a slow, starved worker up to the wall ceiling before declaring it stuck', async () => {
    vi.useFakeTimers();
    const { verifier, workers } = fakeVerifier(5, { wallFactor: 6 });
    const pending = verifier.verify(config, input, true);
    vi.advanceTimersByTime(64);
    workers[0]!.reply({ id: 1, result: { ok: false, code: 'SCORE_REPLAY_INVALID' } });
    await expect(pending).resolves.toEqual({ ok: false, code: 'SCORE_REPLAY_INVALID' });
    const stuck = verifier.verify(config, input, true);
    vi.advanceTimersByTime(65);
    await expect(stuck).resolves.toEqual({ ok: false, code: 'SCORE_VERIFY_TIMEOUT' });
    expect(workers[0]!.terminated).toBe(true);
  });
});
