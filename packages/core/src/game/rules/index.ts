import type { MatchMode } from '../Match';
import {
  collectResults,
  rankByMode,
  type MatchContext,
  type MatchOutcome,
  type MatchRules,
} from './MatchRules';

export class SoloRules implements MatchRules {
  readonly matchMode: MatchMode = 'solo';

  isFinished({ boards }: MatchContext): boolean {
    return boards.every((board) => board.finished);
  }

  resolve(context: MatchContext): MatchOutcome {
    const results = rankByMode(collectResults(context.boards, context.snapshots), context.mode);
    const finished = this.isFinished(context);
    const first = results[0];

    return {
      finished,
      winnerId: finished && first?.endReason === 'goalReached' ? first.playerId : null,
      results,
    };
  }
}

/**
 * Endless play runs until one board is left standing. A mode with a goal instead ends the
 * moment anyone reaches it, and a lone survivor may finish their run, because those modes
 * are won on lines or score rather than on outlasting anyone.
 */
export class VersusRules implements MatchRules {
  readonly matchMode: MatchMode;
  private readonly timeCapTicks: number | undefined;

  constructor(war = false, timeCapTicks?: number) {
    this.matchMode = war ? 'versusWar' : 'versus';
    this.timeCapTicks = timeCapTicks;
  }

  get war(): boolean {
    return this.matchMode === 'versusWar';
  }

  isFinished({ boards, mode, tick }: MatchContext): boolean {
    const alive = boards.filter((board) => !board.finished).length;
    if (alive === 0) return true;
    if (boards.some((board) => board.completed)) return true;
    if (this.timeCapTicks !== undefined && tick >= this.timeCapTicks) return true;

    if (mode.timeLimitTicks !== null) return tick >= mode.timeLimitTicks;
    if (mode.lineGoal !== null) return false;

    return boards.length > 1 && alive <= 1;
  }

  resolve(context: MatchContext): MatchOutcome {
    const results = rankByMode(collectResults(context.boards, context.snapshots), context.mode);
    const finished = this.isFinished(context);

    return {
      finished,
      winnerId: finished ? (results[0]?.playerId ?? null) : null,
      results,
    };
  }
}

/** Coop shares one board, so there is no winner, only contributions to a team result. */
export class CoopRules implements MatchRules {
  readonly matchMode: MatchMode = 'coop';

  isFinished({ boards }: MatchContext): boolean {
    return boards.every((board) => board.finished);
  }

  resolve(context: MatchContext): MatchOutcome {
    const results = [...collectResults(context.boards, context.snapshots)]
      .sort((a, b) => b.score - a.score)
      .map((result, index) => ({ ...result, rank: index + 1 }));

    return { finished: this.isFinished(context), winnerId: null, results };
  }
}

export class TeamWarRules implements MatchRules {
  readonly matchMode: MatchMode = 'teamWar';

  isFinished({ boards }: MatchContext): boolean {
    return boards.filter((board) => !board.finished).length <= 1;
  }

  resolve(context: MatchContext): MatchOutcome {
    const snapshots = context.snapshots ?? context.boards.map((board) => board.snapshot());
    const alive = snapshots.filter((board) => board.status === 'playing');
    const finished = this.isFinished(context);
    const winnerTeamId = finished && alive.length === 1 ? alive[0].boardId : null;
    const teams = snapshots.map((board, index) => ({
      boardId: board.boardId,
      name: `Team ${index === 0 ? 'A' : 'B'}`,
      rank: winnerTeamId !== null && board.boardId !== winnerTeamId ? 2 : 1,
      stats: board.stats,
      survived: board.status === 'playing',
    })).sort((first, second) => first.rank - second.rank);
    const results = collectResults(context.boards, snapshots).map((result) => ({
      ...result,
      rank: teams.find((team) => team.boardId === result.boardId)!.rank,
    })).sort((first, second) => first.rank - second.rank);
    return { finished, winnerId: null, winnerTeamId, teams, results };
  }
}

export function createMatchRules(matchMode: MatchMode, timeCapTicks?: number): MatchRules {
  switch (matchMode) {
    case 'teamWar':
      return new TeamWarRules();
    case 'coop':
      return new CoopRules();
    case 'versus':
      return new VersusRules(false, timeCapTicks);
    case 'versusWar':
      return new VersusRules(true, timeCapTicks);
    default:
      return new SoloRules();
  }
}
