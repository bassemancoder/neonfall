import type { DeltaBoard, DeltaShallow, DeltaWithStats, SnapshotDelta } from '@neonfall/contract/types';
import type { BoardSnapshotView, MatchSnapshot } from '../game';

export type { SnapshotDelta } from '@neonfall/contract/types';

/** One full snapshot in this many broadcasts (one a second at 20Hz); deltas in between. */
export const SNAPSHOT_KEYFRAME_EVERY = 20;

type Fields = Record<string, unknown>;

const MATCH_FIXED = new Set(['matchId', 'matchMode', 'gameMode', 'blockGeometry']);
const MATCH_SPECIAL = new Set(['boards', 'outcome', 'tick']);
const BOARD_FIXED = new Set(['boardId', 'dimensions']);
const BOARD_SPECIAL = new Set(['cells', 'stats', 'architect', 'pilots', 'players']);
const PILOT_FIXED = new Set(['playerId']);
const STATS_SPECIAL = new Set(['stats']);
const OUTCOME_SPECIAL = new Set(['results', 'teams']);
const NONE = new Set<string>();
/** Fields a generic patch may never set or remove: they only change through their own entries or a full snapshot. */
const MATCH_GUARDED = new Set([...MATCH_FIXED, ...MATCH_SPECIAL]);
const BOARD_GUARDED = new Set([...BOARD_FIXED, 'cells', 'stats', 'pilots']);
const PILOT_GUARDED = new Set([...PILOT_FIXED, 'stats']);

function touches(patch: DeltaShallow, guarded: ReadonlySet<string>): boolean {
  for (const key in patch.s) if (guarded.has(key)) return true;
  return (patch.x ?? []).some((key) => guarded.has(key));
}

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) if (!same(left[index], right[index])) return false;
    return true;
  }
  if (Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (!(key in right) || !same((left as Fields)[key], (right as Fields)[key])) return false;
  }
  return true;
}

/** Fills `patch` with the plain fields that changed; false when a fixed field differs. */
function shallow(base: object, next: object, patch: DeltaShallow, fixed: ReadonlySet<string>, special: ReadonlySet<string>): boolean {
  const before = base as Fields;
  const after = next as Fields;
  for (const key in after) {
    if (special.has(key)) continue;
    if (key in before && same(before[key], after[key])) continue;
    if (fixed.has(key)) return false;
    (patch.s ??= {})[key] = after[key];
  }
  for (const key in before) {
    if (special.has(key) || key in after) continue;
    if (fixed.has(key)) return false;
    (patch.x ??= []).push(key);
  }
  return true;
}

function shallowOf(base: object, next: object): DeltaShallow | undefined {
  const patch: DeltaShallow = {};
  shallow(base, next, patch, NONE, NONE);
  return patch.s || patch.x ? patch : undefined;
}

function withStats(base: { stats: object }, next: { stats: object }, fixed: ReadonlySet<string>): DeltaWithStats | null {
  const patch: DeltaWithStats = {};
  if (!shallow(base, next, patch, fixed, STATS_SPECIAL)) return null;
  const stats = shallowOf(base.stats, next.stats);
  if (stats) patch.st = stats;
  return patch;
}

function applyShallow<T extends object>(base: T, patch: DeltaShallow | undefined): T {
  if (!patch) return base;
  const result = { ...base } as Fields;
  for (const key of patch.x ?? []) delete result[key];
  for (const key in patch.s) {
    if (key !== '__proto__') result[key] = patch.s[key];
  }
  return result as T;
}

function applyWithStats<T extends { stats: object }>(base: T, patch: DeltaWithStats | undefined): T {
  if (!patch) return base;
  const result = applyShallow(base, patch);
  if (patch.st) result.stats = applyShallow(base.stats, patch.st);
  return result;
}

function isEmpty(patch: object): boolean {
  for (const _key in patch) return false;
  return true;
}

/** Patches keyed by index must name existing entries. */
function indexed<T>(entries: Record<string, T> | undefined, length: number): boolean {
  for (const key in entries) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) return false;
  }
  return true;
}

/**
 * The base as it would be if every running clock moved on by `elapsed` ticks. Both sides diff
 * against it, so clock fields cost nothing unless a board stopped (they are then sent as set).
 */
function advanceClock(base: MatchSnapshot, elapsed: number): MatchSnapshot {
  const step = (value: number) => value + elapsed;
  return {
    ...base,
    boards: base.boards.map((board) => ({ ...board, tick: step(board.tick),
      stats: { ...board.stats, elapsedTicks: step(board.stats.elapsedTicks) } })),
    outcome: {
      ...base.outcome,
      results: base.outcome.results.map((result) => ({ ...result, elapsedTicks: step(result.elapsedTicks) })),
      ...(base.outcome.teams ? { teams: base.outcome.teams.map((team) => ({ ...team,
        stats: { ...team.stats, elapsedTicks: step(team.stats.elapsedTicks) } })) } : {}),
    },
  };
}

function diffBoard(base: BoardSnapshotView, next: BoardSnapshotView): DeltaBoard | null {
  const delta: DeltaBoard = {};
  if (!shallow(base, next, delta, BOARD_FIXED, BOARD_SPECIAL)) return null;
  if (base.cells.length !== next.cells.length || base.pilots.length !== next.pilots.length) return null;
  for (let index = 0; index < next.cells.length; index++) {
    if (base.cells[index] !== next.cells[index]) (delta.c ??= []).push(index, next.cells[index]!);
  }
  const stats = shallowOf(base.stats, next.stats);
  if (stats) delta.st = stats;
  if (base.architect && next.architect) {
    const architect = shallowOf(base.architect, next.architect);
    if (architect) delta.ar = architect;
  } else if (next.architect) (delta.s ??= {}).architect = next.architect;
  else if (base.architect) (delta.x ??= []).push('architect');
  for (let index = 0; index < next.pilots.length; index++) {
    const pilot = withStats(base.pilots[index]!, next.pilots[index]!, PILOT_FIXED);
    if (!pilot) return null;
    if (!isEmpty(pilot)) (delta.p ??= {})[index] = pilot;
  }
  if (base.players.length !== next.players.length) (delta.s ??= {}).players = next.players;
  else {
    for (let index = 0; index < next.players.length; index++) {
      const player = shallowOf(base.players[index]!, next.players[index]!);
      if (player) (delta.pl ??= {})[index] = player;
    }
  }
  return delta;
}

/** The changes from `previous` to `next`, or null when only a full snapshot can describe them. */
export function diffSnapshot(previous: MatchSnapshot, next: MatchSnapshot): SnapshotDelta | null {
  if (previous.matchId !== next.matchId || previous.boards.length !== next.boards.length || next.tick < previous.tick) return null;
  const base = advanceClock(previous, next.tick - previous.tick);
  const delta: SnapshotDelta = { matchId: next.matchId, baseTick: previous.tick, tick: next.tick };
  if (!shallow(base, next, delta, MATCH_FIXED, MATCH_SPECIAL)) return null;
  for (let index = 0; index < next.boards.length; index++) {
    const board = diffBoard(base.boards[index]!, next.boards[index]!);
    if (!board) return null;
    if (!isEmpty(board)) (delta.b ??= {})[index] = board;
  }
  const outcome: NonNullable<SnapshotDelta['o']> = {};
  shallow(base.outcome, next.outcome, outcome, NONE, OUTCOME_SPECIAL);
  const results = base.outcome.results;
  if (results.length !== next.outcome.results.length) (outcome.s ??= {}).results = next.outcome.results;
  else {
    for (let index = 0; index < results.length; index++) {
      const result = shallowOf(results[index]!, next.outcome.results[index]!);
      if (result) (outcome.r ??= {})[index] = result;
    }
  }
  const baseTeams = base.outcome.teams;
  const nextTeams = next.outcome.teams;
  if (baseTeams && nextTeams && baseTeams.length === nextTeams.length) {
    for (let index = 0; index < nextTeams.length; index++) {
      const team = withStats(baseTeams[index]!, nextTeams[index]!, NONE)!;
      if (!isEmpty(team)) (outcome.t ??= {})[index] = team;
    }
  } else if (nextTeams) (outcome.s ??= {}).teams = nextTeams;
  else if (baseTeams) (outcome.x ??= []).push('teams');
  if (!isEmpty(outcome)) delta.o = outcome;
  return delta;
}

/** One connection's view of a room's broadcasts: full snapshots replace the base, deltas build on it. */
export class SnapshotFollower {
  private latest: MatchSnapshot | null = null;

  full(snapshot: MatchSnapshot): MatchSnapshot {
    this.latest = snapshot;
    return snapshot;
  }

  /** The rebuilt snapshot, or null when the delta does not fit what this connection last saw. */
  delta(delta: SnapshotDelta): MatchSnapshot | null {
    const next = this.latest ? applySnapshotDelta(this.latest, delta) : null;
    if (next) this.latest = next;
    return next;
  }

  reset(): void {
    this.latest = null;
  }
}

/**
 * Rebuilds the next snapshot; null when the delta was made from another base or names cells or
 * entries that do not exist. Shares every unchanged part with `previous`, which it never changes.
 */
export function applySnapshotDelta(previous: MatchSnapshot, delta: SnapshotDelta): MatchSnapshot | null {
  if (previous.matchId !== delta.matchId || previous.tick !== delta.baseTick || delta.tick < previous.tick) return null;
  if (!indexed(delta.b, previous.boards.length) || touches(delta, MATCH_GUARDED)) return null;
  const base = advanceClock(previous, delta.tick - previous.tick);
  const boards: BoardSnapshotView[] = [];
  for (const [index, board] of base.boards.entries()) {
    const change = delta.b?.[index];
    if (!change) {
      boards.push(board);
      continue;
    }
    if (!indexed(change.p, board.pilots.length) || !indexed(change.pl, board.players.length)
      || touches(change, BOARD_GUARDED)) return null;
    for (const key in change.p) if (touches(change.p[key]!, PILOT_GUARDED)) return null;
    const next = applyShallow(board, change);
    if (change.c) {
      if (change.c.length % 2 !== 0) return null;
      const cells = new Uint8Array(board.cells);
      for (let pair = 0; pair < change.c.length; pair += 2) {
        const cell = change.c[pair]!;
        const value = change.c[pair + 1]!;
        if (!Number.isInteger(cell) || cell >= cells.length || !Number.isInteger(value) || value > 255) return null;
        cells[cell] = value;
      }
      next.cells = cells;
    }
    if (change.st) next.stats = applyShallow(board.stats, change.st);
    if (change.ar) {
      if (!board.architect) return null;
      next.architect = applyShallow(board.architect, change.ar);
    }
    if (change.p) next.pilots = board.pilots.map((pilot, pilotIndex) => applyWithStats(pilot, change.p![pilotIndex]));
    if (change.pl) next.players = board.players.map((player, playerIndex) => applyShallow(player, change.pl![playerIndex]));
    boards.push(next);
  }
  let outcome = base.outcome;
  const outcomeChange = delta.o;
  if (outcomeChange) {
    if (!indexed(outcomeChange.r, base.outcome.results.length) || !indexed(outcomeChange.t, base.outcome.teams?.length ?? 0)) return null;
    outcome = applyShallow(base.outcome, outcomeChange);
    if (outcomeChange.r) outcome.results = base.outcome.results.map((result, index) => applyShallow(result, outcomeChange.r![index]));
    if (outcomeChange.t && base.outcome.teams) {
      outcome.teams = base.outcome.teams.map((team, index) => applyWithStats(team, outcomeChange.t![index]));
    }
  }
  return { ...applyShallow(base, delta), tick: delta.tick, boards, outcome };
}
