import type { MatchConfig, MatchSnapshot } from '@neonfall/core/game';
import type { BotSeatAssignment, ClientMessage, TacticsRoundState } from '@neonfall/core/net';

export type BotRunnerReply = Extract<ClientMessage, { type: 'botPlan' | 'botTacticsTurn' }>;

/** Main thread to the bot worker: what the page already received, nothing it could not see itself. */
export type BotWorkerMessage =
  | { type: 'start'; config: Pick<MatchConfig, 'matchId' | 'boards'> }
  | { type: 'assign'; matchId: string; seats: BotSeatAssignment[] }
  | { type: 'snapshot'; snapshot: MatchSnapshot }
  | { type: 'tactics'; state: TacticsRoundState };

export interface BotWorkerPort {
  post(message: BotWorkerMessage): void;
  terminate(): void;
}

function moduleWorker(onReplies: (replies: BotRunnerReply[]) => void, onFailure: () => void): BotWorkerPort {
  const worker = new Worker(new URL('../worker/botWorker.ts', import.meta.url), { type: 'module', name: 'neonfall-bots' });
  worker.addEventListener('message', (event: MessageEvent<BotRunnerReply[]>) => onReplies(event.data));
  worker.addEventListener('error', onFailure);
  return { post: (message) => worker.postMessage(message), terminate: () => worker.terminate() };
}

export type BotWorkerFactory = typeof moduleWorker;

/** Whether this page can offer to plan a room's CPU seats at all. */
export function canRunBots(): boolean {
  return typeof Worker !== 'undefined';
}

/**
 * Plans the room's CPU seats in a worker when the shard assigns them to this page, so neither the
 * shard nor this page's own rendering waits on a placement search. The worker starts only while
 * seats are assigned and is stopped as soon as they are released.
 */
export class BrowserBotRunner {
  private readonly send: (message: BotRunnerReply) => void;
  private readonly onFailure: () => void;
  private readonly createWorker: BotWorkerFactory;
  private worker: BotWorkerPort | null = null;
  private config: Pick<MatchConfig, 'matchId' | 'boards'> | null = null;
  private tacticsState: TacticsRoundState | null = null;
  private matchId: string | null = null;
  private failed = false;

  constructor(send: (message: BotRunnerReply) => void, onFailure: () => void, createWorker: BotWorkerFactory = moduleWorker) {
    this.send = send;
    this.onFailure = onFailure;
    this.createWorker = createWorker;
  }

  get running(): boolean {
    return this.worker !== null;
  }

  /** False once a worker failed on this page; it then stops offering for the rest of the membership. */
  get usable(): boolean {
    return !this.failed && canRunBots();
  }

  started(config: MatchConfig): void {
    this.config = { matchId: config.matchId, boards: config.boards };
    this.worker?.post({ type: 'start', config: this.config });
  }

  tactics(state: TacticsRoundState): void {
    this.tacticsState = state;
    this.worker?.post({ type: 'tactics', state });
  }

  snapshot(snapshot: MatchSnapshot): void {
    if (this.worker && snapshot.matchId === this.matchId) this.worker.post({ type: 'snapshot', snapshot });
  }

  assign(matchId: string, seats: readonly BotSeatAssignment[]): void {
    if (seats.length === 0) {
      this.stop();
      return;
    }
    this.matchId = matchId;
    if (!this.worker) {
      try {
        const worker = this.createWorker((replies) => {
          if (this.worker !== worker) return;
          for (const reply of replies) if (reply.matchId === this.matchId) this.send(reply);
        }, () => {
          if (this.worker !== worker) return;
          this.stop();
          this.failed = true;
          this.onFailure();
        });
        this.worker = worker;
      } catch {
        this.failed = true;
        this.onFailure();
        return;
      }
      if (this.config) this.worker.post({ type: 'start', config: this.config });
      if (this.tacticsState) this.worker.post({ type: 'tactics', state: this.tacticsState });
    }
    this.worker.post({ type: 'assign', matchId, seats: seats.map((seat) => ({ ...seat })) });
  }

  /** The socket that carried the assignment is gone; a new one is assigned afresh. */
  stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.matchId = null;
  }

  dispose(): void {
    this.stop();
    this.config = null;
    this.tacticsState = null;
  }
}
