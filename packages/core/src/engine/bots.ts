export const BOT_DIFFICULTIES = ['easy', 'normal', 'hard', 'ace'] as const;
export type BotDifficulty = (typeof BOT_DIFFICULTIES)[number];

export const DEFAULT_BOT_KIND = 'heuristic';

/**
 * Rides on a PlayerDescriptor, so it crosses postMessage and the wire unchanged. The
 * brains themselves live in the bot layer; this is only the label that selects one, and
 * it sits here so a board can carry it without the engine knowing how bots think.
 */
export interface BotSpec {
  /** Which registered brain drives this seat. Omitted means the default one. */
  kind?: string;
  difficulty: BotDifficulty;
}

export function isBotDifficulty(value: unknown): value is BotDifficulty {
  return typeof value === 'string' && (BOT_DIFFICULTIES as readonly string[]).includes(value);
}
