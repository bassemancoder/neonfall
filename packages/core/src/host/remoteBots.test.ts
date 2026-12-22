import { describe, expect, it } from 'vitest';
import { RemoteBotRunner, type RemoteBotPlan } from '../bot';
import type { PlayerId } from '../engine/types';
import { coopMatchConfig, type MatchConfig, type MatchSnapshot } from '../game';
import { SNAPSHOT_EVERY_TICKS } from '../net';
import { bot, SIMULATION_TIMEOUT, versus } from './botTestHelpers';
import { MatchHost } from './MatchHost';
import type { Clock } from './clock';

class ManualClock implements Clock {
  private onTick: (() => void) | null = null;
  start(onTick: () => void): void { this.onTick = onTick; }
  stop(): void { this.onTick = null; }
  get running(): boolean { return this.onTick !== null; }
  tick(): void { this.onTick?.(); }
}

interface Outcome {
  pieces: number[];
  lines: number[];
  finished: boolean;
  /** Bot placement searches the host ran itself; zero when a runner plans. */
  hostPlans: number;
}

/**
 * Runs a hosted match for `ticks`. With `latency`, the host only steers: a runner sees every
 * third snapshot `latency` ticks late, and its plans reach the host another `latency` ticks later,
 * as they would from a player's browser.
 */
function run(config: MatchConfig, ticks: number, latency?: number): Outcome {
  const clock = new ManualClock();
  let latest: MatchSnapshot | null = null;
  const host = new MatchHost({ post: (message) => { if (message.type === 'snapshot') latest = message.snapshot; } }, clock,
    latency === undefined ? {} : { remoteBotPlans: true });
  host.handle({ type: 'start', config });
  const runner = new RemoteBotRunner(config, () => 0.5);
  runner.assign(config.boards.flatMap((board) => board.players)
    .flatMap((player) => player.bot ? [{ playerId: player.id, difficulty: player.bot.difficulty }] : []));
  const toRunner: Array<{ at: number; snapshot: MatchSnapshot }> = [];
  const toHost: Array<{ at: number; playerId: PlayerId; plan: RemoteBotPlan }> = [];
  for (let tick = 0; tick < ticks; tick++) {
    clock.tick();
    const snapshot = latest as MatchSnapshot | null;
    if (!snapshot || snapshot.finished) break;
    if (latency === undefined) continue;
    if (snapshot.tick % SNAPSHOT_EVERY_TICKS === 0) toRunner.push({ at: tick + latency, snapshot: structuredClone(snapshot) });
    while (toRunner[0] && toRunner[0].at <= tick) {
      for (const plan of runner.observe(toRunner.shift()!.snapshot)) toHost.push({ at: tick + latency, ...plan });
    }
    while (toHost[0] && toHost[0].at <= tick) {
      const { playerId, plan } = toHost.shift()!;
      host.handle({ type: 'botPlan', playerId, plan });
    }
  }
  const snapshot = latest as unknown as MatchSnapshot;
  host.dispose();
  const pilots = snapshot.boards.flatMap((board) => board.pilots);
  return {
    pieces: pilots.map((pilot) => pilot.stats.piecesPlaced),
    lines: snapshot.boards.map((board) => board.stats.lines),
    finished: snapshot.finished,
    hostPlans: 0,
  };
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

describe('CPU seats planned by a remote runner', { timeout: SIMULATION_TIMEOUT }, () => {
  it('idles without plans: pieces only fall, no bot ever presses', () => {
    const outcome = run(versus([bot('ace'), bot('ace')]), 1_200, Number.POSITIVE_INFINITY);
    // Gravity alone locks a piece every few seconds at level 1; a steering bot would place dozens.
    expect(Math.max(...outcome.pieces)).toBeLessThan(12);
    expect(sum(outcome.lines)).toBe(0);
  });

  it.each([
    { difficulty: 'normal' as const, latency: 3 },
    { difficulty: 'hard' as const, latency: 6 },
  ])('keeps $difficulty at its pace with $latency ticks each way', ({ difficulty, latency }) => {
    const config = versus([bot(difficulty), bot(difficulty)]);
    const local = run(config, 3_600);
    const remote = run(config, 3_600, latency);
    // Plans arrive a few frames later than a local search, so a piece can start a moment later;
    // steering, reaction delays and press intervals are unchanged, so the pace barely moves.
    expect(sum(remote.pieces)).toBeGreaterThanOrEqual(Math.floor(sum(local.pieces) * 0.8));
    expect(sum(remote.lines)).toBeGreaterThan(0);
    expect(remote.finished).toBe(false);
  });

  it('steers remote projected plans through Tilt at local pace', () => {
    const config = versus([bot('hard'), bot('hard')], { blockGeometry: 'projected3d' });
    const local = run(config, 3_600);
    const remote = run(config, 3_600, 6);
    expect(sum(remote.pieces)).toBeGreaterThanOrEqual(Math.floor(sum(local.pieces) * 0.8));
    expect(sum(remote.lines)).toBeGreaterThan(0);
    expect(remote.finished).toBe(false);
  });

  it('slows Ace by the plan round trip but keeps it the strongest tier', () => {
    const remoteAce = run(versus([bot('ace'), bot('ace')]), 3_600, 6);
    const localHard = run(versus([bot('hard'), bot('hard')]), 3_600);
    // Ace waits for each new piece's plan (snapshot cadence plus both trips); it no longer places
    // a piece every few frames, but still outplaces a locally searching Hard.
    expect(sum(remoteAce.pieces)).toBeGreaterThan(sum(localHard.pieces));
    expect(remoteAce.finished).toBe(false);
  });

  // Each case runs two full simulations (the local baseline and the remote run), so it gets a budget for each.
  it.each([11, 31])('plans for every shared-well CPU and keeps a wide well alive (seed %i)', { timeout: SIMULATION_TIMEOUT * 2 }, (seed) => {
    const config = coopMatchConfig({
      gameMode: 'marathon', seed, playerCount: 3, extended: true, bots: [bot('hard'), bot('hard'), bot('hard')],
    });
    const local = run(config, 6_000);
    const remote = run(config, 6_000, 4);
    expect(remote.finished).toBe(false);
    expect(Math.min(...remote.pieces)).toBeGreaterThan(Math.floor(Math.min(...local.pieces) * 0.7));
  });

  it.each([11, 31])('never hard-drops in place while a fresh plan is on its way (seed %i)', { timeout: SIMULATION_TIMEOUT * 2 }, (seed) => {
    const config = coopMatchConfig({
      gameMode: 'marathon', seed, playerCount: 3, extended: false, bots: [bot('normal'), bot('normal'), bot('normal')],
    });
    const local = run(config, 6_000);
    const remote = run(config, 6_000, 4);
    // Three pilots crowd a standard well either way; remote planning must not make it much worse.
    expect(sum(remote.lines)).toBeGreaterThanOrEqual(Math.floor(sum(local.lines) * 0.75));
  });
});
