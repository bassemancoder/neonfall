import type { RoomTournament } from '@neonfall/core/net';
import { matchRooms, matchSeats, type PartyMatch, type PartyView } from '@neonfall/core/net/party';

type PartyEvent = NonNullable<PartyView['event']>;

/** The live game room this member is seated in (their own team's well in co-op). */
export function myPartyGame(view: PartyView | null): { matchId: string; roomCode: string } | null {
  const event = view?.event;
  if (!view || !event || event.status !== 'running') return null;
  for (const current of event.matches) {
    const codes = event.rooms[current.id];
    if (!codes || current.status !== 'playing') continue;
    const index = matchRooms(event, current, view.settings).findIndex((seats) => seats.some((seat) => seat.member === view.you));
    const roomCode = index >= 0 ? codes[index] : undefined;
    if (roomCode) return { matchId: current.id, roomCode };
  }
  return null;
}

/** Every open game room, for watching; sequential events have one match (co-op: one room per team). */
export function livePartyGames(view: PartyView | null): Array<{ matchId: string; roomCode: string; side: number | null }> {
  const event = view?.event;
  if (!view || !event) return [];
  return event.matches.flatMap((current) => {
    const codes = event.rooms[current.id];
    if (!codes || current.status !== 'playing') return [];
    const rooms = matchRooms(event, current, view.settings);
    return codes.map((roomCode, index) => ({
      matchId: current.id, roomCode, side: codes.length > 1 ? rooms[index]?.[0]?.side ?? null : null,
    }));
  });
}

export function memberName(view: PartyView, id: string): string {
  return view.members.find((member) => member.id === id)?.name ?? '—';
}

export interface PartyBreakInfo {
  match: PartyMatch;
  /** Server time the next game opens. */
  nextGameAt: number;
  /** The viewer plays in this match. */
  mine: boolean;
}

function playsIn(view: PartyView, event: PartyEvent, current: PartyMatch): boolean {
  return current.sides.some((side) => side !== null && (event.entrants[side]?.members.includes(view.you) ?? false));
}

/**
 * The break to show in the lobby: the viewer's own match first; otherwise, while the viewer has no game
 * of their own, the first match on a break (the whole party's, one game at a time).
 */
export function partyBreak(view: PartyView | null): PartyBreakInfo | null {
  const event = view?.event;
  if (!view || !event || event.status !== 'running') return null;
  const resting = event.matches.filter((current) => event.nextGameAt[current.id] !== undefined && current.status !== 'done');
  const own = resting.find((current) => playsIn(view, event, current));
  if (own) return { match: own, nextGameAt: event.nextGameAt[own.id]!, mine: true };
  if (myPartyGame(view)) return null;
  const first = resting[0];
  return first ? { match: first, nextGameAt: event.nextGameAt[first.id]!, mine: false } : null;
}

export function entrantName(view: PartyView, event: PartyEvent, entrant: number | null): string | null {
  if (entrant === null) return null;
  const members = event.entrants[entrant]?.members ?? [];
  const names = members.map((id) => memberName(view, id));
  if (view.settings.teams === 'pairs' && names.length === 1) names.push('CPU');
  return names.join(' + ');
}

export function stageTitle(event: PartyEvent, stage: number): { key: 'final' | 'round' | 'game'; number: number } {
  if (event.format === 'manual') return { key: 'game', number: stage + 1 };
  if (event.format === 'bracket') {
    const last = Math.max(...event.matches.map((entry) => entry.stage));
    return stage === last ? { key: 'final', number: stage + 1 } : { key: 'round', number: stage + 1 };
  }
  return { key: 'round', number: stage + 1 };
}

export function stages(event: PartyEvent): Array<{ stage: number; matches: PartyMatch[] }> {
  const byStage = new Map<number, PartyMatch[]>();
  for (const current of event.matches) byStage.set(current.stage, [...byStage.get(current.stage) ?? [], current]);
  return [...byStage.entries()].sort((first, second) => first[0] - second[0]).map(([stage, matches]) => ({ stage, matches }));
}

/** CPUs fill the seats nobody holds. */
export function cpuFill(view: PartyView, event: PartyEvent, current: PartyMatch): number {
  return matchSeats(event, current, view.settings).filter((seat) => seat.member === null).length;
}

/**
 * A party series shown through the game screen's tournament progress: no host action, and a
 * "Next game in" countdown between games. Times are converted to this device's clock.
 */
export function partyRoomProgress(view: PartyView | null, roomCode: string | null | undefined, offsetMs: number): RoomTournament | null {
  const event = view?.event;
  if (!view || !event || !roomCode) return null;
  const matchId = Object.entries(event.rooms).find(([, codes]) => codes.includes(roomCode))?.[0];
  const current = matchId ? event.matches.find((entry) => entry.id === matchId) : undefined;
  if (!matchId || !current) return null;
  const nextGameAt = event.nextGameAt[matchId];
  return {
    tournamentId: view.code, matchId, round: current.stage + 1, rounds: 1, bestOf: event.bestOf,
    wins: [...current.wins], games: current.games.length, watchable: true,
    finished: current.status === 'done' || event.status !== 'running',
    ...(nextGameAt !== undefined ? { nextGameAt: nextGameAt - offsetMs } : {}),
  };
}
