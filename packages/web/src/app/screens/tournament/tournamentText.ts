import { translate } from '@/i18n';
import {
  isWatchableRound, nextTournament,
  type TournamentCatalog, type TournamentMe, type TournamentSummary,
} from '@neonfall/core/net';

export function formatWait(ms: number): string {
  const minutes = Math.ceil(Math.max(0, ms) / 60_000);
  if (ms <= 0 || minutes < 1) return translate('under a minute');
  if (minutes < 60) return translate('{{minutes}} min', { minutes });
  return translate('{{hours}} h {{minutes}} min', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

/** The lobby's live countdown, which ticks every second: seconds below an hour. */
export function formatCountdown(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  if (total >= 3600) return formatWait(ms);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return translate('{{seconds}} s', { seconds });
  return translate('{{minutes}} min {{seconds}} s', { minutes, seconds: String(seconds).padStart(2, '0') });
}

export function formatClock(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(timestamp);
}

const AZURE_REGION_NAMES: Readonly<Record<string, string>> = {
  canadacentral: 'Canada Central',
  westeurope: 'West Europe',
  southeastasia: 'Southeast Asia',
  local: 'Local',
};

export function tournamentLocation(region: string | undefined, shard: number): string {
  if (!region) return `Shard ${shard}`;
  return AZURE_REGION_NAMES[region] ?? region;
}

function nextAt(startsAt: number, now: number): string {
  return translate('Next tournament at {{clock}} in {{time}}', { clock: formatClock(startsAt), time: formatWait(startsAt - now) });
}

/** The tournament a player most likely cares about: a live one, then the next to start. */
export function pickTournament(catalog: TournamentCatalog | null, now: number): TournamentSummary | null {
  if (!catalog) return null;
  return catalog.tournaments.find((summary) => summary.status === 'running') ??
    catalog.tournaments.find((summary) => summary.status === 'registration') ??
    catalog.tournaments.find((summary) => summary.startsAt > now) ?? null;
}

export interface EntrySummary {
  text: string;
  live: boolean;
}

/** One line for the main screen; without a catalog it still counts down to the fixed schedule. */
export function entrySummary(catalog: TournamentCatalog | null, now: number): EntrySummary {
  const current = pickTournament(catalog, now);
  if (current?.status === 'running') {
    const final = current.live.find((match) => match.round === current.rounds);
    if (final) return { text: translate('Final live: watch now'), live: true };
    if (current.live.length > 0) return { text: translate('Semifinals live: watch now'), live: true };
    return { text: translate('Tournament live: round {{round}} of {{rounds}}', { round: current.currentRound, rounds: current.rounds }), live: true };
  }
  if (current?.status === 'registration') {
    const wait = current.startsAt - now;
    return {
      text: `${wait <= 0 ? translate('Tournament starting now') : nextAt(current.startsAt, now)} · ${
        translate('Registration open: {{count}} of {{max}} players', { count: current.entrants, max: current.maxEntrants })}`,
      live: false,
    };
  }
  return { text: nextAt(current?.startsAt ?? nextTournament(now).startsAt, now), live: false };
}

export function roundLabel(round: number, rounds: number): string {
  if (round === rounds) return translate('Final');
  if (isWatchableRound(round, rounds)) return translate('Semifinals');
  return translate('Round {{round}}', { round });
}

export function statusLabel(summary: TournamentSummary): string {
  switch (summary.status) {
    case 'registration': return translate('Registration open');
    case 'running': return translate('Running');
    case 'finished': return translate('Finished');
    case 'cancelled': return translate('Cancelled');
    default: return translate('Scheduled');
  }
}

export function meText(me: TournamentMe): string | null {
  switch (me.state) {
    case 'registered': return translate('You are registered. Keep this screen open so you are checked in at the start.');
    case 'dropped': return translate('You were not here when it started, so you were left out.');
    case 'waiting': return translate('Waiting for your next opponent.');
    case 'ready': return me.opponent
      ? translate('Your match against {{name}} ({{rating}}) is ready.', { name: me.opponent.name, rating: me.opponent.rating })
      : translate('Waiting for your next opponent.');
    case 'playing': return me.opponent
      ? translate('Your match against {{name}} is being played.', { name: me.opponent.name })
      : translate('Waiting for your next opponent.');
    case 'eliminated': return translate('You were knocked out in round {{round}}.', { round: me.round ?? 1 });
    case 'champion': return translate('You won the tournament!');
    case 'cancelled': return translate('Not enough players checked in. The tournament was cancelled.');
    case 'finished': return translate('The tournament is over.');
    default: return null;
  }
}

/** A ready match joins by itself once; after the player leaves it, they rejoin by choice. */
export function autoJoinCode(me: TournamentMe | null, currentRoom: string | null, declined: ReadonlySet<string>): string | null {
  if (!me?.roomCode || (me.state !== 'ready' && me.state !== 'playing')) return null;
  if (currentRoom === me.roomCode || declined.has(me.roomCode)) return null;
  return me.roomCode;
}
