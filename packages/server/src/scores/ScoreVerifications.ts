import { randomBytes } from 'node:crypto';
import { SCORE_VERIFICATION_ID, type SubmitResult } from '@neonfall/core/net';

export interface ScoreVerificationsOptions {
  now: () => number;
  /** How long an upload may take before its reply becomes a pending job instead. */
  replyAfterMs: number;
  pollAfterMs: number;
  /** How long a finished result stays readable. */
  keepMs: number;
  maxJobs: number;
  /** Maps a failure after the 202 into the result the browser reads, as the router would have. */
  failure: (error: unknown) => SubmitResult;
  id?: () => string;
}

interface Job {
  id: string;
  ownerId: string;
  result: SubmitResult | null;
  expiresAt: number;
}

export interface ScoreReply {
  pending: boolean;
  result: SubmitResult;
}

/**
 * Lets a slow upload answer at once and finish in the background. Jobs live only in this
 * process: a restart or handover forgets them, and the browser then resubmits the same run.
 */
export class ScoreVerifications {
  private readonly options: ScoreVerificationsOptions;
  private readonly jobs = new Map<string, Job>();

  constructor(options: ScoreVerificationsOptions) {
    this.options = options;
  }

  get size(): number {
    return this.jobs.size;
  }

  async reply(ownerId: string, work: Promise<SubmitResult>): Promise<ScoreReply> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.options.replyAfterMs); });
    let settled: { result: SubmitResult } | null;
    try {
      settled = await Promise.race([work.then((result) => ({ result })), late]);
    } finally {
      clearTimeout(timer);
    }
    if (settled) return { pending: false, result: settled.result };

    this.prune();
    // Full: keep the original synchronous behaviour rather than drop work it already admitted.
    if (this.jobs.size >= this.options.maxJobs) return { pending: false, result: await work };
    const job: Job = { id: this.newId(), ownerId, result: null, expiresAt: Number.POSITIVE_INFINITY };
    this.jobs.set(job.id, job);
    void work.then(
      (result) => { job.result = result; },
      (error: unknown) => { job.result = this.options.failure(error); },
    ).finally(() => { job.expiresAt = this.options.now() + this.options.keepMs; });
    return { pending: true, result: this.pendingResult(job) };
  }

  /** Another account's or a forgotten job is indistinguishable from an unknown id. */
  status(ownerId: string, id: string): SubmitResult | null {
    this.prune();
    const job = this.jobs.get(id);
    if (!job || job.ownerId !== ownerId) return null;
    return job.result ?? this.pendingResult(job);
  }

  private pendingResult(job: Job): SubmitResult {
    return { accepted: false, rank: null, verification: { id: job.id, pollAfterMs: this.options.pollAfterMs } };
  }

  private prune(): void {
    const now = this.options.now();
    for (const [id, job] of this.jobs) {
      if (job.expiresAt <= now) this.jobs.delete(id);
    }
  }

  private newId(): string {
    for (;;) {
      const id = this.options.id?.() ?? randomBytes(16).toString('base64url').slice(0, 22);
      if (!SCORE_VERIFICATION_ID.test(id)) throw new Error('Invalid verification id');
      if (!this.jobs.has(id)) return id;
    }
  }
}
