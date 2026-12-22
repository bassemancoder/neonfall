import { isAnonGuestTag } from '@neonfall/core/net';

const FALLBACK = 'Anon-00000';

/**
 * Guests do not name themselves: each is dealt an anonymous tag such as Anon-04217, the only guest
 * name the server admits. A few digit runs read as blocked words (about 0.1%), so those are drawn again.
 */
export function randomGuestTag(): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    const [value] = crypto.getRandomValues(new Uint32Array(1));
    const tag = `Anon-${String(value! % 100_000).padStart(5, '0')}`;
    if (isAnonGuestTag(tag)) return tag;
  }
  return FALLBACK;
}
