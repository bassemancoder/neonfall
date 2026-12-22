import { BotDirector } from '../bot';
import type { BotDifficulty, BotSpec } from '../engine/bots';
import { createMatch, versusMatchConfig, type MatchConfig, type MatchSnapshot, type MatchTickResult } from '../game';
import type { Clock } from './clock';
import { MatchHost } from './MatchHost';

class ManualClock implements Clock {
  private onTick: (() => void) | null = null;

  start(onTick: () => void): void {
    this.onTick = onTick;
  }

  stop(): void {
    this.onTick = null;
  }

  get running(): boolean {
    return this.onTick !== null;
  }

  advance(ticks: number): void {
    for (let i = 0; i < ticks && this.onTick; i++) this.onTick();
  }
}

/**
 * Shared runner budget for the fixed-tick bot simulations. Verification runs four Vitest
 * workers alongside typecheck and lint, which measured roughly 3.5x slower than an isolated
 * run, so a budget sized for a quiet machine fails on contention rather than on a defect.
 * This bounds a genuine hang; it is not a production frame-time allowance, and the simulated
 * tick counts and assertions are unchanged.
 */
export const SIMULATION_TIMEOUT = 30_000;

export function bot(difficulty: BotDifficulty): BotSpec {
  return { difficulty };
}

/** Runs a match on a hand-driven clock and hands back the last frame the host posted. */
export function play(config: MatchConfig, ticks: number, onSnapshot?: (snapshot: MatchSnapshot) => void): MatchSnapshot {
  const clock = new ManualClock();
  const state: { latest: MatchSnapshot | null } = { latest: null };
  const host = new MatchHost(
    {
      post: (message) => {
        if (message.type === 'snapshot') {
          state.latest = message.snapshot;
          onSnapshot?.(message.snapshot);
        }
      },
    },
    clock,
  );

  host.handle({ type: 'start', config });
  clock.advance(ticks);
  host.dispose();

  if (!state.latest) throw new Error('The host did not publish a match snapshot');
  return state.latest;
}

export const versus = (
  bots: (BotSpec | null)[],
  overrides: Partial<Parameters<typeof versusMatchConfig>[0]> = {},
) =>
  versusMatchConfig({
    gameMode: 'marathon',
    seed: 4242,
    playerCount: bots.length,
    bots,
    ...overrides,
  });

/** Drives a match by hand so a test can inflict an affliction mid-play. */
export function table(config: MatchConfig, onTick?: (result: MatchTickResult) => void) {
  const match = createMatch(config);
  const director = new BotDirector(config);
  let snapshot = match.snapshot();

  return {
    match,
    run(ticks: number) {
      for (let i = 0; i < ticks; i++) {
        for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
        const result = match.advance();
        snapshot = result.snapshot;
        onTick?.(result);
      }
      return snapshot;
    },
  };
}

export const solo = (difficulty: BotDifficulty) =>
  versusMatchConfig({
    gameMode: 'marathon',
    seed: 31,
    playerCount: 2,
    bots: [bot(difficulty), bot(difficulty)],
  });
