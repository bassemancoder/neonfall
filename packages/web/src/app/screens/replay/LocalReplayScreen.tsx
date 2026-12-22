import type { MatchConfig, MatchReplay } from '@neonfall/core/game';
import { parseDailyChallengeId, type LeaderboardScope } from '@neonfall/core/net';
import { STANDARD_BOARD } from '@neonfall/core/engine/constants';
import { translate, translateLabel } from '@/i18n';
import type { RoundRecording } from '@/net/roundRecording';
import { RecordingPlaybackSource } from '@/worker/RecordingPlayback';
import { LEADERBOARD_SCOPE_LABELS, dailyModeName, modeLabel } from '../../format';
import { ReplayViewer } from './ReplayViewer';

function matchScope(config: MatchConfig): LeaderboardScope {
  const board = config.boards[0];
  switch (config.matchMode) {
    case 'coop': return (board?.dimensions?.width ?? STANDARD_BOARD.width) > STANDARD_BOARD.width ? 'coopWide' : 'coopStandard';
    case 'versus': return 'versus';
    case 'versusWar': return board?.powers ? 'powers' : 'war';
    case 'teamWar': return 'teamWar';
    default: return 'solo';
  }
}

/** The finished game's mode and match type, as its results named it. */
export function replayTitle(config: MatchConfig): string {
  const daily = parseDailyChallengeId(config.dailyChallengeId);
  if (daily) return translate('Daily {{mode}}', { mode: dailyModeName(daily.mode) });
  const solo = config.matchMode === 'solo';
  const mode = modeLabel(config.gameMode, solo);
  const title = solo ? mode : `${translateLabel(LEADERBOARD_SCOPE_LABELS[matchScope(config)])} ${mode}`;
  return config.gameMode === 'chill' ? `${title} | ${translate('Level {{level}}', { level: config.chillLevel ?? 1 })}` : title;
}

function soloPlayerName(config: MatchConfig): { playerName: string } | object {
  const players = config.boards.flatMap((board) => board.players);
  return players.length === 1 && players[0] ? { playerName: players[0].name } : {};
}

/** Watches a game this device just played, from its recorded inputs. */
export function LocalReplayScreen({ replay, onBack }: {
  replay: MatchReplay; onBack: () => void;
}) {
  const daily = parseDailyChallengeId(replay.config.dailyChallengeId);
  return <ReplayViewer recording={replay} purpose="local" title={replayTitle(replay.config)}
    label={translate('Local replay viewer')} playerLabel={translate('Replay player')}
    {...soloPlayerName(replay.config)}
    {...(daily ? { date: { value: daily.date, utc: false } } : {})} onBack={onBack} />;
}

/** Watches an online round again from the frames this page received while it was played. */
export function RoundReplayScreen({ recording, snapshotHz, onBack }: {
  recording: RoundRecording; snapshotHz: number; onBack: () => void;
}) {
  const header: MatchReplay = { version: 1, config: recording.config, frames: [], totalTicks: recording.totalTicks };
  return <ReplayViewer recording={header}
    source={(handlers) => new RecordingPlaybackSource(recording, handlers, snapshotHz)}
    title={replayTitle(recording.config)}
    label={translate('Online replay viewer')} playerLabel={translate('Replay player')}
    {...soloPlayerName(recording.config)} onBack={onBack} />;
}
