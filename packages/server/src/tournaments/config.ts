import {
  TOURNAMENT_SLOTS, isTournamentSlot, tournamentId, type TournamentSlot, type TournamentTime,
} from '@neonfall/core/net';

/**
 * Parses NEONFALL_TOURNAMENT_SLOTS ("jst=2,jst22=2,utc=1,utc22=1,est=0,est22=0").
 * Unset means shard 0 hosts every slot, which is what a single local server wants; a partial or
 * malformed value fails startup.
 */
export function tournamentHostsFrom(value: string | undefined): Record<TournamentSlot, number> {
  const hosts = Object.fromEntries(TOURNAMENT_SLOTS.map((slot) => [slot, 0])) as Record<TournamentSlot, number>;
  if (value === undefined || value.trim() === '') return hosts;
  const seen = new Set<string>();
  for (const pair of value.split(',')) {
    const [slot, shard, extra] = pair.trim().split('=');
    if (!isTournamentSlot(slot) || extra !== undefined || !/^\d{1,2}$/.test(shard ?? '') || Number(shard) > 31 || seen.has(slot)) {
      throw new Error('NEONFALL_TOURNAMENT_SLOTS must map every slot once, for example jst=2,jst22=2,utc=1,utc22=1,est=0,est22=0.');
    }
    seen.add(slot);
    hosts[slot] = Number(shard);
  }
  if (seen.size !== TOURNAMENT_SLOTS.length) {
    throw new Error('NEONFALL_TOURNAMENT_SLOTS must map every slot once, for example jst=2,jst22=2,utc=1,utc22=1,est=0,est22=0.');
  }
  return hosts;
}

/**
 * NEONFALL_DEV_TOURNAMENT=<minutes> opens registration for a local tournament that starts that many minutes after
 * boot. It is refused with Cosmos, so a deployed shard can never be given one.
 */
export function devTournamentFrom(value: string | undefined, now: number, persistent: boolean): TournamentTime | null {
  if (value === undefined || value.trim() === '') return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60) {
    throw new Error('NEONFALL_DEV_TOURNAMENT must be the minutes until the local test tournament starts (above 0, at most 60).');
  }
  if (persistent) throw new Error('NEONFALL_DEV_TOURNAMENT is for local servers only and cannot be used with Cosmos.');
  const date = '2100-01-01';
  return { id: tournamentId(date, 'est'), date, slot: 'est', startsAt: now + Math.round(minutes * 60_000), registrationOpensAt: now };
}
