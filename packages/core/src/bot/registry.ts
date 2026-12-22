import {
  DEFAULT_BOT_KIND,
  isBotDifficulty,
  type Bot,
  type BotContext,
  type BotFactory,
  type BotSpec,
} from './types';

const factories = new Map<string, BotFactory>();

/**
 * Adding a new brain is one call: implement Bot, register it under a kind, and it becomes
 * selectable everywhere a BotSpec is accepted. Nothing else in the codebase names a kind.
 */
export function registerBot(kind: string, factory: BotFactory): void {
  factories.set(kind, factory);
}

export function botKinds(): string[] {
  return [...factories.keys()];
}

export function isBotKind(kind: unknown): kind is string {
  return typeof kind === 'string' && factories.has(kind);
}

export function createBot(spec: BotSpec, context: BotContext): Bot {
  const kind = spec.kind ?? DEFAULT_BOT_KIND;
  const factory = factories.get(kind);
  if (!factory) throw new Error(`No bot is registered under the kind "${kind}"`);
  return factory(context);
}

/** Validates an untrusted spec, which is what arrives from a lobby over a socket. */
export function isBotSpec(value: unknown): value is BotSpec {
  if (typeof value !== 'object' || value === null) return false;
  const spec = value as Partial<BotSpec>;
  if (!isBotDifficulty(spec.difficulty)) return false;
  return spec.kind === undefined || isBotKind(spec.kind);
}
