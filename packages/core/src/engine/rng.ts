/**
 * mulberry32 — 32-bit state, uniform enough for piece randomisation and trivially
 * serialisable, which is what rollback snapshots and replay logs need.
 */
export interface Rng {
  seed: number;
}

export function createRng(seed: number): Rng {
  return { seed: seed >>> 0 };
}

export function cloneRng(rng: Rng): Rng {
  return { seed: rng.seed };
}

export function nextU32(rng: Rng): number {
  rng.seed = (rng.seed + 0x6d2b79f5) >>> 0;
  let t = rng.seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}

/** Unbiased integer in [0, bound) via rejection sampling. */
export function nextInt(rng: Rng, bound: number): number {
  const limit = 0x100000000 - (0x100000000 % bound);
  let value = nextU32(rng);
  while (value >= limit) value = nextU32(rng);
  return value % bound;
}

export function shuffleInPlace<T>(rng: Rng, items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = nextInt(rng, i + 1);
    const a = items[i] as T;
    items[i] = items[j] as T;
    items[j] = a;
  }
}
