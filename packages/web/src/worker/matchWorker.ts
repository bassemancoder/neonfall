import { createIntervalClock, MatchHost, ReplayHost } from '@neonfall/core/host';
import type { MatchWorkerMessage, WorkerToMain } from '@neonfall/core/host';
import { E2EClock, type E2EClockReply } from './e2eClock';

/**
 * Worker entry point. The engine runs here, off the main thread, which mirrors the
 * eventual server-authoritative model: identical simulation, inputs in, snapshots out.
 */
const ctx = self as unknown as {
  postMessage(message: WorkerToMain | E2EClockReply): void;
  addEventListener(type: 'message', handler: (event: MessageEvent<MatchWorkerMessage>) => void): void;
};

const testClock = import.meta.env.NEONFALL_E2E_CONTROL
  ? new E2EClock(createIntervalClock(), (message) => ctx.postMessage(message))
  : undefined;
const port = { post: (message: WorkerToMain) => ctx.postMessage(message) };
let host: MatchHost | null = null;
let replay: ReplayHost | null = null;
let disposed = false;

ctx.addEventListener('message', ({ data: message }) => {
  if (disposed) return;
  if (testClock?.handle(message)) return;
  if (message.type === 'dispose') {
    disposed = true;
    host?.dispose();
    replay?.dispose();
    return;
  }
  if (message.type === 'startReplay') {
    host?.dispose();
    host = null;
    replay?.dispose();
    replay = new ReplayHost(port);
    replay.handle(message);
    return;
  }
  if (message.type === 'replaySpeed' || message.type === 'replaySeek') { replay?.handle(message); return; }
  if (message.type === 'start') {
    replay?.dispose();
    replay = null;
    host ??= new MatchHost(port, testClock);
  }
  if (replay) {
    if (message.type === 'pause' || message.type === 'resume') replay.handle(message);
  } else host?.handle(message);
});
ctx.postMessage({ type: 'ready' });
