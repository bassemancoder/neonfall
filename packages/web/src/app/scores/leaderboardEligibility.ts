import type { MatchConfig } from '@neonfall/core/game';
import { scoreScopeFor, type RoomLeaderboardEligibility } from '@neonfall/core/net';
import type { ScoreRun, ScoreStatus } from './useScoreSubmission';
import { translate, translateLabel } from '@/i18n';

export interface LeaderboardEligibility {
  eligible: boolean;
  description: string;
}

export interface EligibilityOptions {
  online: boolean;
  signedIn: boolean;
  daily?: boolean;
  closed?: boolean;
  revoked?: boolean;
  startUnavailable?: boolean;
}

export function unranked(description: string): LeaderboardEligibility {
  return { eligible: false, description: translate('Unranked: {{reason}}', { reason: translateLabel(description) }) };
}

export function leaderboardEligibility(config: MatchConfig, options: EligibilityOptions): LeaderboardEligibility {
  if (config.gameMode === 'chill') {
    return unranked(`${config.matchMode === 'solo' ? 'Practice' : 'Chill'} has device-local records only.`);
  }
  const scope = scoreScopeFor(config);
  if (!options.daily && scope === null) {
    if (config.boards.some((board) => board.players.some((player) => player.bot))) {
      return unranked('games with CPUs do not submit scores.');
    }
    return unranked('this game configuration has no leaderboard.');
  }
  if (!options.online) return unranked('Online mode is required before starting.');
  if (!options.signedIn) return unranked('sign in before starting.');
  if (options.startUnavailable) return unranked('the leaderboard server could not be reached when this game started.');
  if (options.revoked) return unranked("this run's account or Online permission is no longer valid.");
  if (options.daily && options.closed) return unranked('this Daily challenge has closed.');
  const result = options.daily ? 'today\'s Daily result' : config.matchMode === 'teamWar' ? "P1's team result"
    : config.matchMode === 'versus' || config.matchMode === 'versusWar' ? "P1's result"
      : config.matchMode === 'coop' ? 'the team result' : 'your result';
  return { eligible: true, description: translate('Leaderboard eligible: {{result}} can be submitted. Saving and placement are not guaranteed.', { result: translateLabel(result) }) };
}

export function resultLeaderboardEligibility(
  eligibility: LeaderboardEligibility | null,
  status: ScoreStatus | null,
): LeaderboardEligibility | null {
  if (!status || status.state === 'idle') return eligibility;
  switch (status.state) {
    case 'unknown':
    case 'cancelled': return null;
    case 'guest': return unranked('this game started without a signed-in account.');
    case 'noTicket': return unranked('the leaderboard server could not be reached when this game started.');
    case 'local': return unranked('this game started Offline.');
    case 'unavailable': return unranked('the score replay is unavailable.');
    case 'submitting':
    case 'verifying': return eligibility
      ? { eligible: true, description: translate('Leaderboard submission pending. Saving and placement are not yet confirmed.') }
      : null;
    case 'result':
      if (status.result.accepted) return { eligible: true, description: translate('Leaderboard score saved.') };
      if (status.result.reason === 'notBetter' || status.result.reason === 'belowCutoff') {
        return { eligible: true, description: translate('Leaderboard eligible, but this result did not improve your saved standing.') };
      }
      if (status.result.reason === 'duplicate') return null;
      return unranked('this result was not accepted for the leaderboard.');
  }
}

export function runLeaderboardEligibility(
  config: MatchConfig, run: ScoreRun | null, options: Pick<EligibilityOptions, 'closed'> = {},
  revoked = !!(run?.permission?.signal.aborted || run?.account?.signal.aborted),
): LeaderboardEligibility | null {
  if (!run) return null;
  return leaderboardEligibility(config, { ...options, online: run.permission?.mode === 'online',
    signedIn: run.account !== null && (run.ranked || run.startUnavailable === true),
    startUnavailable: run.startUnavailable === true, daily: run.purpose.kind === 'daily', revoked });
}

export function hostedLeaderboardEligibility(metadata: RoomLeaderboardEligibility | undefined): LeaderboardEligibility | null {
  if (!metadata) return null;
  if (metadata.state === 'eligible') {
    const shared = metadata.scope === 'coopStandard' || metadata.scope === 'coopWide' || metadata.scope === 'teamWar';
    return { eligible: true, description: translate(shared
      ? "Leaderboard eligible: the team result can be submitted under the original host's account, not each viewer's. Saving and placement are not guaranteed."
      : "Leaderboard eligible: the player result can be submitted under the original host's account, not each viewer's. Saving and placement are not guaranteed.") };
  }
  switch (metadata.reason) {
    case 'hostAccount': return unranked('the host must sign in before joining the room.');
    case 'substitute': return unranked('a CPU substitute was used in this round.');
    case 'configuration': return unranked('this room setup does not submit leaderboard scores.');
  }
}