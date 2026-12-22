import { parentPort } from 'node:worker_threads';
import { BotRunnerSession } from '@neonfall/core/net/botRunner';
import type { ServerMessage } from '@neonfall/core/net';

/**
 * The mixed-shard benchmark's stand-in for players' browsers: every simulated peer's CPU planning runs
 * here, off the thread whose stalls the benchmark measures, as it runs off the shard in production.
 */
export interface BotRunnerWorkerRequest {
  key: string;
  message: Extract<ServerMessage, { type: 'started' | 'botAssignment' | 'snapshot' | 'tacticsState' }>;
}

const sessions = new Map<string, BotRunnerSession>();

parentPort?.on('message', ({ key, message }: BotRunnerWorkerRequest) => {
  let session = sessions.get(key);
  if (!session) {
    session = new BotRunnerSession(Math.random);
    sessions.set(key, session);
  }
  let replies: unknown[] = [];
  if (message.type === 'started') session.start(message.config);
  else if (message.type === 'botAssignment') replies = session.assign(message.matchId, message.seats);
  else if (message.type === 'snapshot') replies = session.snapshot(message.snapshot);
  else replies = session.tactics(message.state);
  if (replies.length > 0) parentPort?.postMessage({ key, replies });
});
