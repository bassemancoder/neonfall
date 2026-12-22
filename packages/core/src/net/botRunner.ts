import { RemoteBotRunner } from '../bot/remote';
import { chooseTacticsTurn } from '../bot/tactics';
import { isTacticsFinished, tacticsCurrentPlayer, tacticsStateFromView } from '../engine/tactics';
import type { PlayerId } from '../engine/types';
import type { MatchConfig, MatchSnapshot } from '../game/Match';
import type { BotSeatAssignment, ClientMessage } from './protocol';
import { decodeTacticsView, type TacticsRoundState } from './tactics';

type BotMessage = Extract<ClientMessage, { type: 'botPlan' | 'botTacticsTurn' }>;

/**
 * The browser side of a room's CPU seats: fed the assignment, the round's configuration and every
 * snapshot or Tactics state the page already receives, it answers with the plans to send.
 * The shard only steers; it never searches for a CPU move itself.
 */
export class BotRunnerSession {
  private readonly random: () => number;
  private assignment: { matchId: string; seats: BotSeatAssignment[] } | null = null;
  private config: Pick<MatchConfig, 'matchId' | 'boards'> | null = null;
  private runner: RemoteBotRunner | null = null;
  private tacticsSent = -1;
  private lastTactics: TacticsRoundState | null = null;

  constructor(random: () => number) {
    this.random = random;
  }

  get active(): boolean {
    return this.assignment !== null && this.assignment.seats.length > 0;
  }

  /** A real-time round's configuration, from `started`; a new round drops the previous round's planners. */
  start(config: Pick<MatchConfig, 'matchId' | 'boards'>): void {
    if (this.config?.matchId === config.matchId) return;
    this.config = config;
    this.runner = null;
    this.sync();
  }

  assign(matchId: string, seats: readonly BotSeatAssignment[]): BotMessage[] {
    this.assignment = seats.length > 0 ? { matchId, seats: seats.map((seat) => ({ ...seat })) } : null;
    // The shard may have lost an earlier answer (a new socket, a hand-off), so the current turn is planned again.
    this.tacticsSent = -1;
    this.runner = null;
    this.sync();
    return this.lastTactics ? this.tactics(this.lastTactics) : [];
  }

  reset(): void {
    this.assignment = null;
    this.config = null;
    this.runner = null;
    this.tacticsSent = -1;
    this.lastTactics = null;
  }

  snapshot(snapshot: MatchSnapshot): BotMessage[] {
    const runner = this.runner;
    if (!runner || snapshot.matchId !== this.assignment?.matchId) return [];
    const matchId = snapshot.matchId;
    return runner.observe(snapshot).map(({ playerId, plan }) => ({ type: 'botPlan', matchId, playerId, plan }));
  }

  tactics(state: TacticsRoundState): BotMessage[] {
    this.lastTactics = state;
    const assignment = this.assignment;
    if (!assignment || state.matchId !== assignment.matchId) return [];
    const view = decodeTacticsView(state.view);
    if (!view || isTacticsFinished(view) || view.turn <= this.tacticsSent) return [];
    const playerId: PlayerId | undefined = state.seats[tacticsCurrentPlayer(view)]?.playerId;
    const difficulty = assignment.seats.find((seat) => seat.playerId === playerId)?.difficulty;
    if (!playerId || !difficulty) return [];
    this.tacticsSent = view.turn;
    const turn = chooseTacticsTurn(tacticsStateFromView(view, Math.floor(this.random() * 0x100000000) >>> 0), difficulty);
    return [{
      type: 'botTacticsTurn', matchId: assignment.matchId, playerId,
      move: {
        turn: turn.turn, pick: turn.pick, fromHold: turn.fromHold, path: [...turn.path],
        ...(turn.burn ? { burn: true } : turn.blow ? { blow: true } : {}),
      },
    }];
  }

  private sync(): void {
    const assignment = this.assignment;
    const config = this.config;
    if (!assignment || !config || config.matchId !== assignment.matchId) {
      this.runner = null;
      return;
    }
    this.runner ??= new RemoteBotRunner(config, this.random);
    this.runner.assign(assignment.seats);
  }
}
