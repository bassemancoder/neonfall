import { parentPort } from 'node:worker_threads';
import { verifyCanonicalRun } from './verify';
import type { VerifyWorkerReply, VerifyWorkerRequest } from './WorkerVerifier';

/** Worker-thread entry: replays submitted runs so the shard's event loop keeps serving rooms. */
const port = parentPort;
if (!port) throw new Error('The score verifier must run in a worker thread');

/**
 * This thread's own CPU time in milliseconds. On a busy, swapping B1 shard the wall clock ran 2-5x
 * ahead of the replay's real work, failing honest runs, so the budget charges only CPU time.
 */
function threadCpuMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

/** One job at a time, so a warm-up never shares a real run's CPU accounting. */
let queue: Promise<void> = Promise.resolve();

port.on('message', (job: VerifyWorkerRequest) => {
  const reply = (message: VerifyWorkerReply) => port.postMessage(message);
  queue = queue.then(() => verifyCanonicalRun(job.config, job, { budgetMs: job.budgetMs, now: threadCpuMs }, job.requireFinished)
    .then((result) => reply({ id: job.id, result }), (error: unknown) => reply({
      id: job.id, error: error instanceof Error ? error.name : 'Error',
    })));
});
