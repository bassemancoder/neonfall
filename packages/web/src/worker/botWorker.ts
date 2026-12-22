import { BotRunnerSession } from '@neonfall/core/net/botRunner';
import type { BotRunnerReply, BotWorkerMessage } from '../net/botRunner';

/**
 * Plans the CPU seats the shard assigned to this page. The search runs here, off the page's main
 * thread; the shard only steers each CPU toward the placements this worker sends.
 */
const ctx = self as unknown as {
  postMessage(replies: BotRunnerReply[]): void;
  addEventListener(type: 'message', handler: (event: MessageEvent<BotWorkerMessage>) => void): void;
};

const session = new BotRunnerSession(Math.random);

ctx.addEventListener('message', ({ data: message }) => {
  let replies: BotRunnerReply[] = [];
  if (message.type === 'start') session.start(message.config);
  else if (message.type === 'assign') replies = session.assign(message.matchId, message.seats);
  else if (message.type === 'snapshot') replies = session.snapshot(message.snapshot);
  else replies = session.tactics(message.state);
  if (replies.length > 0) ctx.postMessage(replies);
});
