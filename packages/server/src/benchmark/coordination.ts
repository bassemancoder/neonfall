import { isIP } from 'node:net';

export const WORKERS = 4;
export const STAGES = [12, 16, 20, 24] as const;

export class Coordination {
  readonly workers = new Map<number, { ip: string; seen: number; codes: Set<string>; ready: boolean; done: boolean; result: unknown }>();
  phase: 'idle' | 'creating' | 'measuring' | 'draining' | 'between' | 'finished' | 'stopped' = 'idle';
  stage = -1;
  failure: string | null = null;
  startedAt = 0;
  endsAt = 0;
  readonly results: unknown[] = [];
  private permit: { worker: number; at: number } | null = null;
  private lastCreate = -Infinity;
  private readonly now: () => number;
  private readonly stageMs: number;

  constructor(now: () => number = Date.now, stageMs = 120_000) {
    if (!Number.isInteger(stageMs) || stageMs < 100 || stageMs > 120_000) throw new Error('Invalid stage duration');
    this.now = now;
    this.stageMs = stageMs;
  }

  stop(reason: string) {
    if (this.phase === 'finished' || this.phase === 'stopped') return;
    this.failure = reason;
    this.phase = 'stopped';
  }

  hello(id: number, ip: string) {
    if (!Number.isInteger(id) || id < 0 || id >= WORKERS || isIP(ip) !== 4) throw new Error('Invalid worker identity');
    const previous = this.workers.get(id);
    if (previous && previous.ip !== ip) throw new Error('Worker egress changed');
    if ([...this.workers].some(([other, worker]) => other !== id && worker.ip === ip)) throw new Error('Workers share an outbound IP');
    if (!previous && this.phase !== 'idle') throw new Error('Late worker');
    if (!previous) this.workers.set(id, { ip, seen: this.now(), codes: new Set(), ready: false, done: false, result: null });
    return this.heartbeat(id);
  }

  heartbeat(id: number) {
    const worker = this.workers.get(id);
    if (!worker) throw new Error('Unknown worker');
    worker.seen = this.now();
    this.check();
    return this.view();
  }

  view() {
    return { phase: this.phase, stage: this.stage, roomsPerWorker: this.stage < 0 ? 0 : STAGES[this.stage] / WORKERS,
      remainingMs: Math.max(0, this.endsAt - this.now()), failure: this.failure, workers: this.workers.size,
      created: this.createdCount, ready: [...this.workers.values()].filter((worker) => worker.ready).length,
      done: [...this.workers.values()].filter((worker) => worker.done).length };
  }

  get createdCount() { return [...this.workers.values()].reduce((sum, worker) => sum + worker.codes.size, 0); }
  get creationPending() { return this.permit !== null; }

  check() {
    if (this.phase === 'idle' || this.phase === 'finished' || this.phase === 'stopped') return;
    if ([...this.workers.values()].some((worker) => this.now() - worker.seen > 15_000)) this.stop('Worker lease expired');
    if (this.phase === 'creating' && this.now() - this.startedAt > 90_000) this.stop('Stage setup timed out');
    if (this.permit && this.now() - this.permit.at > 10_000) this.stop('Creation acknowledgement timed out');
    if (this.phase === 'measuring' && this.now() >= this.endsAt) this.phase = 'draining';
    if (this.phase === 'draining' && this.now() > this.endsAt + 30_000) this.stop('Stage cleanup timed out');
  }

  advance() {
    this.check();
    if (!['idle', 'between'].includes(this.phase) || this.workers.size !== WORKERS) throw new Error('Stage cannot start');
    if (this.stage + 1 >= STAGES.length) { this.phase = 'finished'; return this.view(); }
    this.stage++;
    for (const worker of this.workers.values()) {
      if (this.now() - worker.seen > 15_000) throw new Error('Worker unavailable');
      worker.codes.clear(); worker.ready = false; worker.done = false; worker.result = null;
    }
    this.permit = null;
    this.startedAt = this.now();
    this.endsAt = 0;
    this.phase = 'creating';
    return this.view();
  }

  acquire(id: number) {
    this.heartbeat(id);
    const worker = this.workers.get(id)!;
    if (this.phase !== 'creating' || worker.codes.size >= STAGES[this.stage] / WORKERS) return false;
    if (this.permit?.worker === id) return true;
    if (this.permit || this.now() - this.lastCreate < 1_000) return false;
    this.permit = { worker: id, at: this.now() };
    return true;
  }

  created(id: number, code: string) {
    this.heartbeat(id);
    if (this.phase !== 'creating' || this.permit?.worker !== id || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(code)
      || [...this.workers.values()].some((worker) => worker.codes.has(code))) throw new Error('Invalid creation receipt');
    this.workers.get(id)!.codes.add(code);
    this.lastCreate = this.now();
    this.permit = null;
  }

  ready(id: number) {
    this.heartbeat(id);
    if (this.phase !== 'creating' || this.workers.get(id)!.codes.size !== STAGES[this.stage] / WORKERS) throw new Error('Worker not ready');
    this.workers.get(id)!.ready = true;
    if ([...this.workers.values()].every((worker) => worker.ready)) {
      this.phase = 'measuring';
      this.startedAt = this.now();
      this.endsAt = this.now() + this.stageMs;
    }
    return this.view();
  }

  inventory(count: number) {
    this.check();
    if (this.phase === 'idle' || this.phase === 'between' || this.phase === 'finished') {
      if (count !== 0) this.stop('Target has unrelated rooms');
    } else if (this.phase === 'creating' || this.phase === 'measuring') {
      const upper = this.createdCount + (this.permit ? 1 : 0);
      if (count < this.createdCount || count > upper) this.stop('Unexpected target room inventory');
    } else if (this.phase === 'draining' && (count < 0 || count > this.createdCount)) this.stop('Unexpected target room inventory');
  }

  done(id: number, result: unknown) {
    this.heartbeat(id);
    if (this.phase === 'creating' || this.phase === 'measuring') this.stop('Worker ended before the stage deadline');
    if (!['draining', 'stopped'].includes(this.phase)) throw new Error('Unexpected stage completion');
    const worker = this.workers.get(id)!;
    worker.done = true; worker.result = result;
    if (this.phase === 'draining' && [...this.workers.values()].every((entry) => entry.done)) {
      this.results.push({ stage: this.stage, games: STAGES[this.stage], startedAt: new Date(this.startedAt).toISOString(),
        endedAt: new Date(this.endsAt).toISOString(), workers: [...this.workers].map(([workerId, entry]) => ({ worker: workerId, result: entry.result })) });
      this.phase = 'between';
    }
    return this.view();
  }

  recordResult(id: number, stage: number, result: unknown) {
    this.heartbeat(id);
    if (stage !== this.stage) throw new Error('Stale stage result');
    const worker = this.workers.get(id)!;
    if (!worker.done) throw new Error('Worker has not finished');
    worker.result = result;
    const completed = this.results.find((entry) => (entry as { stage: number }).stage === stage) as
      { workers: { worker: number; result: unknown }[] } | undefined;
    if (completed) completed.workers.find((entry) => entry.worker === id)!.result = result;
  }
}