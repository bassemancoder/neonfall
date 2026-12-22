import { describe, expect, it } from 'vitest';
import { BotDirector } from '../bot';
import { SIMULATION_TIMEOUT } from '../host/botTestHelpers';
import { Match, localMatchConfig, type MatchSnapshot } from '../game';
import { SNAPSHOT_EVERY_TICKS } from './protocol';
import { applySnapshotDelta, diffSnapshot, type SnapshotDelta } from './snapshotDelta';

const CASES = [
  { name: 'solo cosmic', matchMode: 'solo', playerCount: 1, extended: false, powers: false, gameMode: 'cosmic' },
  { name: 'war-2 projected', matchMode: 'versusWar', playerCount: 2, extended: false, powers: false, gameMode: 'marathon', blockGeometry: 'projected3d' },
  { name: 'powers-6', matchMode: 'versusWar', playerCount: 6, extended: false, powers: true, gameMode: 'marathon' },
  { name: 'coop-wide-6', matchMode: 'coop', playerCount: 6, extended: true, powers: false, gameMode: 'marathon' },
  { name: 'team-war', matchMode: 'teamWar', playerCount: 4, extended: false, powers: false, gameMode: 'marathon' },
  { name: 'cosmic-versus', matchMode: 'versus', playerCount: 2, extended: false, powers: false, gameMode: 'cosmic' },
  { name: 'architect-coop', matchMode: 'coop', playerCount: 3, extended: false, powers: false, gameMode: 'architect' },
] as const;

function broadcasts(options: (typeof CASES)[number], ticks: number): MatchSnapshot[] {
  const { name: _name, ...config } = options;
  const matchConfig = localMatchConfig({ ...config, seed: 4242 });
  for (const board of matchConfig.boards) for (const player of board.players) player.bot = { difficulty: 'hard' };
  const match = new Match(matchConfig);
  const bots = new BotDirector(matchConfig);
  const snapshots = [match.snapshot()];
  let snapshot = snapshots[0]!;
  while (snapshot.tick < ticks && !snapshot.finished) {
    for (const input of bots.observe(snapshot)) match.enqueue(input.playerId, input.actions);
    snapshot = match.advance().snapshot;
    if (snapshot.tick % SNAPSHOT_EVERY_TICKS === 0 || snapshot.finished) snapshots.push(snapshot);
  }
  return snapshots;
}

describe('snapshot deltas', { timeout: SIMULATION_TIMEOUT }, () => {
  it.each(CASES)('rebuild every broadcast exactly in $name', (options) => {
    const snapshots = broadcasts(options, 1500);
    for (let index = 1; index < snapshots.length; index++) {
      const base = snapshots[index - 1]!;
      const before = structuredClone(base);
      const delta = diffSnapshot(base, snapshots[index]!);
      expect(delta, `tick ${snapshots[index]!.tick}`).not.toBeNull();
      const rebuilt = applySnapshotDelta(base, JSON.parse(JSON.stringify(delta)) as SnapshotDelta);
      expect(rebuilt, `tick ${snapshots[index]!.tick}`).toEqual(snapshots[index]);
      expect(base).toEqual(before);
    }
  });

  it('sends nothing but the tick when only the clocks moved', () => {
    const [, second] = broadcasts(CASES[0], 30);
    const later = structuredClone(second!);
    later.tick += 3;
    for (const board of later.boards) {
      board.tick += 3;
      board.stats.elapsedTicks += 3;
    }
    for (const result of later.outcome.results) result.elapsedTicks += 3;
    expect(diffSnapshot(second!, later)).toEqual({ matchId: second!.matchId, baseTick: second!.tick, tick: second!.tick + 3 });
  });

  it('refuses deltas from another base, another match, or naming missing entries', () => {
    const [first, second, third] = broadcasts(CASES[2], 30);
    const delta = diffSnapshot(second!, third!)!;
    expect(applySnapshotDelta(first!, delta)).toBeNull();
    expect(diffSnapshot(first!, { ...third!, matchId: 'other' })).toBeNull();
    const at = (patch: Partial<SnapshotDelta>) => applySnapshotDelta(second!, { ...delta, ...patch });
    expect(at({ b: { 6: {} } })).toBeNull();
    expect(at({ b: { 0: { c: [0] } } })).toBeNull();
    expect(at({ b: { 0: { c: [second!.boards[0]!.cells.length, 1] } } })).toBeNull();
    expect(at({ b: { 0: { c: [0, 256] } } })).toBeNull();
    expect(at({ b: { 0: { p: { 1: {} } } } })).toBeNull();
    expect(at({ o: { r: { 9: {} } } })).toBeNull();
    expect(at({ b: { '00': {} } })).toBeNull();
    expect(at({ b: { 0: { s: { cells: null } } } })).toBeNull();
    expect(at({ b: { 0: { x: ['cells'] } } })).toBeNull();
    expect(at({ b: { 0: { s: { dimensions: { width: 1, height: 1 } } } } })).toBeNull();
    expect(at({ b: { 0: { s: { pilots: [] } } } })).toBeNull();
    expect(at({ s: { boards: [] } })).toBeNull();
    expect(at({ x: ['outcome'] })).toBeNull();
    expect(at({ s: { matchId: 'other' } })).toBeNull();
    expect(at({ b: { 0: { p: { 0: { s: { playerId: 'p9' } } } } } })).toBeNull();
    expect(at({ b: { 0: { p: { 0: { x: ['stats'] } } } } })).toBeNull();
    const polluted = applySnapshotDelta(second!, JSON.parse(`{"matchId":"${delta.matchId}","baseTick":${delta.baseTick},"tick":${delta.tick},"s":{"__proto__":{"polluted":true}}}`) as SnapshotDelta);
    expect(Object.getPrototypeOf(polluted)).toBe(Object.prototype);
  });
});
