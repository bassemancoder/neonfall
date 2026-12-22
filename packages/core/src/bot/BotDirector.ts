import { createRng } from '../engine/rng';
import type { PlayerId } from '../engine/types';
import type { MatchConfig, MatchSnapshot } from '../game/Match';
import { createBot } from './registry';
import type { RemotePlanBook } from './remote';
import type { Bot, BotInput } from './types';

export interface BotDirectorCheckpoint {
  version: 1;
  substitutes: PlayerId[];
  activations: Array<{ playerId: PlayerId; count: number }>;
  bots: Array<{ playerId: PlayerId; state: unknown }>;
}

/** Keeps each bot's stream clear of the bag, the garbage holes and the power rolls. */
const BOT_SEED_STRIDE = 0x9e3779b9;

function hasExactKeys(value: unknown, expected: readonly string[]): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  const shape = [...expected].sort();
  return keys.length === shape.length && keys.every((key, index) => key === shape[index]);
}

/**
 * Owns the bots in one match and hands their keypresses back for the host to enqueue.
 * It is given the frame that was just posted to the renderers, so a bot reacts to exactly
 * what a player would have been looking at.
 */
export class BotDirector {
  private readonly bots = new Map<PlayerId, Bot>();
  private readonly substitutes = new Set<PlayerId>();
  private readonly activations = new Map<PlayerId, number>();
  private readonly config: MatchConfig;
  private readonly plans: RemotePlanBook | undefined;

  /** With `plans`, bots steer toward placements a browser searched for instead of searching here. */
  constructor(config: MatchConfig, plans?: RemotePlanBook) {
    this.config = config;
    this.plans = plans;
    let index = 0;
    for (const board of config.boards) {
      for (const player of board.players) {
        if (!player.bot) continue;
        index++;
        this.bots.set(
          player.id,
          createBot(player.bot, {
            playerId: player.id,
            seat: player.seat,
            difficulty: player.bot.difficulty,
            rotationMode: player.config?.rotationMode ?? 'srs',
            rng: createRng((config.seed + BOT_SEED_STRIDE * index) >>> 0),
            ...(plans ? { planner: plans.planner(player.id) } : {}),
          }),
        );
      }
    }
  }

  get empty(): boolean {
    return this.bots.size === 0;
  }

  isSubstitute(playerId: PlayerId): boolean {
    return this.substitutes.has(playerId);
  }

  hasBot(playerId: PlayerId): boolean {
    return this.bots.has(playerId);
  }

  setSubstitute(playerId: PlayerId, active: boolean): void {
    if (!active) {
      if (this.substitutes.delete(playerId)) this.bots.delete(playerId);
      return;
    }
    if (this.bots.has(playerId)) return;
    const players = this.config.boards.flatMap((board) => board.players);
    const player = players.find((entry) => entry.id === playerId);
    if (!player || player.bot) return;
    const activation = (this.activations.get(playerId) ?? 0) + 1;
    this.activations.set(playerId, activation);
    this.bots.set(playerId, createBot({ difficulty: 'normal' }, {
      playerId, seat: player.seat, difficulty: 'normal',
      rotationMode: player.config?.rotationMode ?? 'srs',
      rng: createRng((this.config.seed + Math.imul(BOT_SEED_STRIDE, players.length + player.seat + 1) +
        Math.imul(0x85ebca6b, activation)) >>> 0),
      ...(this.plans ? { planner: this.plans.planner(playerId) } : {}),
    }));
    this.substitutes.add(playerId);
  }

  checkpoint(): BotDirectorCheckpoint {
    return structuredClone({
      version: 1 as const,
      substitutes: [...this.substitutes],
      activations: [...this.activations].map(([playerId, count]) => ({ playerId, count })),
      bots: [...this.bots].map(([playerId, bot]) => {
        if (!bot.checkpoint) throw new Error(`Bot ${bot.kind} does not support checkpoints`);
        return { playerId, state: bot.checkpoint() };
      }),
    });
  }

  restoreCheckpoint(checkpoint: BotDirectorCheckpoint): void {
    if (!hasExactKeys(checkpoint, ['version', 'substitutes', 'activations', 'bots']) ||
      checkpoint.version !== 1 || !Array.isArray(checkpoint.substitutes) ||
      !Array.isArray(checkpoint.activations) || !Array.isArray(checkpoint.bots) ||
      checkpoint.substitutes.length > this.config.boards.flatMap((board) => board.players).length ||
      checkpoint.activations.length > this.config.boards.flatMap((board) => board.players).length ||
      checkpoint.bots.length > this.config.boards.flatMap((board) => board.players).length) {
      throw new Error('Invalid bot director checkpoint');
    }
    const players = this.config.boards.flatMap((board) => board.players);
    const byId = new Map(players.map((player) => [player.id, player]));
    const substitutes = new Set<PlayerId>();
    for (const playerId of checkpoint.substitutes) {
      const player = byId.get(playerId);
      if (!player || player.bot || substitutes.has(playerId)) throw new Error('Invalid bot substitute checkpoint');
      substitutes.add(playerId);
    }
    const activations = new Map<PlayerId, number>();
    for (const entry of checkpoint.activations) {
      if (!hasExactKeys(entry, ['playerId', 'count']) || typeof entry.playerId !== 'string' ||
        !Number.isSafeInteger(entry.count)) {
        throw new Error('Invalid bot activation checkpoint');
      }
      const { playerId, count } = entry;
      if (!byId.has(playerId) || !Number.isSafeInteger(count) || count < 0 || count > 1_000_000 ||
        activations.has(playerId)) throw new Error('Invalid bot activation checkpoint');
      activations.set(playerId, count);
    }
    for (const playerId of substitutes) {
      if ((activations.get(playerId) ?? 0) < 1) throw new Error('Invalid bot activation checkpoint');
    }

    this.activations.clear();
    for (const [playerId, count] of activations) this.activations.set(playerId, count);
    for (const playerId of substitutes) {
      this.activations.set(playerId, (this.activations.get(playerId) ?? 1) - 1);
      this.setSubstitute(playerId, true);
    }
    for (const [playerId, count] of activations) this.activations.set(playerId, count);

    const restored = new Set<PlayerId>();
    for (const entry of checkpoint.bots) {
      if (!entry || typeof entry.playerId !== 'string' || Object.keys(entry).length !== 2 ||
        !Object.hasOwn(entry, 'state') || restored.has(entry.playerId)) {
        throw new Error('Invalid bot state checkpoint');
      }
      const bot = this.bots.get(entry.playerId);
      if (!bot?.restoreCheckpoint) throw new Error(`Bot ${bot?.kind ?? 'unknown'} cannot restore checkpoints`);
      bot.restoreCheckpoint(entry.state);
      restored.add(entry.playerId);
    }
    if (restored.size !== this.bots.size || [...this.bots.keys()].some((playerId) => !restored.has(playerId))) {
      throw new Error('Incomplete bot state checkpoint');
    }
  }

  observe(snapshot: MatchSnapshot): BotInput[] {
    if (this.bots.size === 0 || snapshot.finished) return [];

    const inputs: BotInput[] = [];
    for (const board of snapshot.boards) {
      const opponents = snapshot.boards.filter((other) => other !== board);

      for (const pilot of board.pilots) {
        const bot = this.bots.get(pilot.playerId);
        if (!bot) continue;

        const actions = bot.observe({
          tick: snapshot.tick,
          matchMode: snapshot.matchMode,
          gameMode: snapshot.gameMode,
          board,
          pilot,
          opponents,
        });
        if (actions.length > 0) inputs.push({ playerId: pilot.playerId, actions });
      }
    }
    return inputs;
  }
}
