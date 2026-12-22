import { describe, expect, it, vi } from 'vitest';
import { versusMatchConfig } from '@neonfall/core/game';
import { play } from '@neonfall/core/host/botTestHelpers';
import { BotRunnerSession } from '@neonfall/core/net/botRunner';
import { BrowserBotRunner, type BotRunnerReply, type BotWorkerFactory, type BotWorkerMessage } from './botRunner';

/** Runs the real session in-thread, as the module worker would. */
function inlineWorkers() {
  const created: Array<{ messages: BotWorkerMessage[]; terminated: boolean; fail: () => void }> = [];
  const factory: BotWorkerFactory = (onReplies, onFailure) => {
    const session = new BotRunnerSession(() => 0.25);
    const entry = { messages: [] as BotWorkerMessage[], terminated: false, fail: onFailure };
    created.push(entry);
    return {
      post(message) {
        entry.messages.push(message);
        let replies: BotRunnerReply[] = [];
        if (message.type === 'start') session.start(message.config);
        else if (message.type === 'assign') replies = session.assign(message.matchId, message.seats);
        else if (message.type === 'snapshot') replies = session.snapshot(message.snapshot);
        else replies = session.tactics(message.state);
        if (replies.length > 0) onReplies(replies);
      },
      terminate() { entry.terminated = true; },
    };
  };
  return { created, factory };
}

function cpuMatch() {
  const config = versusMatchConfig({ gameMode: 'marathon', seed: 77, playerCount: 2, bots: [null, { difficulty: 'hard' }] });
  return { config, snapshots: [play(config, 1)] };
}

describe('the browser bot runner', () => {
  it('starts a worker only for an assignment, replays what it missed, and plans the assigned seat', () => {
    const { created, factory } = inlineWorkers();
    const sent: BotRunnerReply[] = [];
    const runner = new BrowserBotRunner((message) => sent.push(message), vi.fn(), factory);
    const { config, snapshots } = cpuMatch();
    runner.started(config);
    runner.snapshot(snapshots.at(-1)!);
    expect(created).toHaveLength(0);

    const cpu = config.boards[1]!.players[0]!.id;
    runner.assign(config.matchId, [{ playerId: cpu, difficulty: 'hard' }]);
    expect(created).toHaveLength(1);
    expect(created[0]!.messages.map((message) => message.type)).toEqual(['start', 'assign']);
    runner.snapshot(snapshots.at(-1)!);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'botPlan', matchId: config.matchId, playerId: cpu, plan: { generation: 0 } });

    runner.assign(config.matchId, []);
    expect(created[0]!.terminated).toBe(true);
    expect(runner.running).toBe(false);
  });

  it('ignores snapshots of another round and stops offering after a worker failure', () => {
    const { created, factory } = inlineWorkers();
    const failed = vi.fn();
    const runner = new BrowserBotRunner(() => {}, failed, factory);
    const { config, snapshots } = cpuMatch();
    runner.started(config);
    runner.assign('another-round', [{ playerId: config.boards[1]!.players[0]!.id, difficulty: 'easy' }]);
    runner.snapshot(snapshots.at(-1)!);
    expect(created[0]!.messages.map((message) => message.type)).toEqual(['start', 'assign']);

    created[0]!.fail();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(created[0]!.terminated).toBe(true);
    expect(runner.usable).toBe(false);
  });

  it('reports a page that cannot start a worker as unusable', () => {
    const failed = vi.fn();
    const runner = new BrowserBotRunner(() => {}, failed, () => { throw new Error('no workers'); });
    runner.assign('round-1', [{ playerId: 'p2', difficulty: 'easy' }]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(runner.running).toBe(false);
    expect(runner.usable).toBe(false);
  });
});
