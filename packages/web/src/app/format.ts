import { TICKS_PER_SECOND } from '@neonfall/core/engine/constants';
import type { BotDifficulty } from '@neonfall/core/engine/bots';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { DailyModeId, LeaderboardScope, LobbyFeedbackPreset } from '@neonfall/core/net';
import type { TacticsLength } from '@neonfall/core/engine/tactics';
import type { ChillCategory, ChillRecord } from './chill/chillStats';
import { getLanguage, translate, translateLabel } from '../i18n';

export const LOBBY_FEEDBACK_LABELS: Record<LobbyFeedbackPreset, string> = {
  hi: 'Hi!',
  oneMoment: 'One moment',
  letsGo: "Let's go!",
  goodGame: 'Good game!',
  playAgain: 'Play again?',
  thanks: 'Thanks!',
  goodLuck: 'Good luck!',
  lastGame: 'Last game for me',
  niceOne: 'Nice one!',
};

export function formatTime(ticks: number): string {
  const totalSeconds = ticks / TICKS_PER_SECOND;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const hundredths = Math.floor((totalSeconds * 100) % 100);
  return `${minutes}:${seconds.toString().padStart(2, '0')}.${hundredths
    .toString()
    .padStart(2, '0')}`;
}

export function formatScore(score: number): string {
  return score.toLocaleString(getLanguage() === 'en' ? 'en-US' : getLanguage());
}

export const MODE_LABELS: Record<GameModeId, string> = {
  marathon: 'Marathon',
  sprint: 'Sprint 40',
  ultra: 'Ultra 2:00',
  blitz: 'Blitz 1:00',
  cosmic: 'Cosmic',
  chill: 'Chill',
  architect: 'Architect',
};

/** Short Daily objective names and lengths, shared by the Daily play screen and the in-game status. */
export function dailyModeName(mode: DailyModeId): string {
  return mode === 'blitz' ? translate('Blitz') : mode === 'ultra' ? translate('Ultra') : translateLabel(MODE_LABELS.marathon);
}

export function dailyModeLength(mode: DailyModeId): string {
  return mode === 'blitz' ? translate('1 min') : mode === 'ultra' ? translate('2 min') : translate('60 min max');
}

export const LEADERBOARD_SCOPE_LABELS: Record<LeaderboardScope, string> = {
  solo: 'Single player',
  coopStandard: 'Co-op',
  coopWide: 'Co-op Wide',
  versus: 'Versus',
  war: 'Versus War',
  powers: 'Versus War: Powers',
  teamWar: 'Team War 2v2',
};

export function modeLabel(mode: GameModeId, solo = false): string {
  return translateLabel(mode === 'chill' && solo ? 'Practice' : MODE_LABELS[mode]);
}

export const MODE_BLURBS: Record<GameModeId, string> = {
  marathon: 'Endless. Every ten lines the gravity tightens.',
  sprint: 'Clear forty lines as fast as you can.',
  ultra: 'Two minutes. Score as high as possible.',
  blitz: 'One minute. Score as high as possible.',
  cosmic: 'Survive laser strikes and floating debris as the pace rises.',
  chill: 'Your pace. One fixed level, no time limit.',
  architect: 'Complete blueprints for points. Faster earns more; finish before the time runs out.',
};

export type LocalMode = 'versus' | 'versusWar' | 'versusWarPowers' | 'coop' | 'coopExtended' | 'teamWar' | 'tactics';

export function chillCategoryLabel(category: ChillCategory): string {
  return translateLabel(category === 'solo' ? 'Solo' : LOCAL_MODES.find((mode) => mode.value === category)!.label);
}

export function chillOwnerLabel(record: ChillRecord): string {
  if (record.team) return translate('Team {{team}}', { team: record.team });
  if (record.category === 'coop' || record.category === 'coopExtended') return translate('Team');
  return `P${record.seat + 1}`;
}

export const BOT_LABELS: Record<BotDifficulty, string> = {
  easy: 'Easy',
  normal: 'Normal',
  hard: 'Hard',
  ace: 'Ace',
};

export const TACTICS_LENGTH_LABELS: Record<TacticsLength, string> = { quick: 'Quick', standard: 'Standard', long: 'Long' };

export const LOCAL_MODES: Array<{ value: LocalMode; label: string; blurb: string }> = [
  {
    value: 'versus',
    label: 'Versus',
    blurb: 'One board each. Same pieces, best result wins.',
  },
  {
    value: 'versusWar',
    label: 'Versus War',
    blurb: 'One board each, and your cleared lines are dumped on everyone else.',
  },
  {
    value: 'versusWarPowers',
    label: 'Versus War: Powers',
    blurb: 'War, plus charged pieces that pay out when you clear the line they sit in.',
  },
  {
    value: 'coop',
    label: 'Co-op',
    blurb: 'One standard board, one piece each, one shared score.',
  },
  {
    value: 'coopExtended',
    label: 'Co-op Wide',
    blurb: 'A double-width board so everyone has room to work.',
  },
  {
    value: 'teamWar',
    label: 'Team War 2v2',
    blurb: 'Two shared wells. Two players per team. Last team standing wins.',
  },
  {
    value: 'tactics',
    label: 'Tactics',
    blurb: 'One shared well, one piece per turn. Plan, steal lines, build heat.',
  },
];
