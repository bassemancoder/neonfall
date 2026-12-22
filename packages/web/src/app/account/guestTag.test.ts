import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAnonGuestTag } from '@neonfall/core/net';
import { randomGuestTag } from './guestTag';

function draws(...values: number[]) {
  const queue = [...values];
  return vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
    (array as Uint32Array)[0] = queue.shift() ?? 0;
    return array;
  });
}

afterEach(() => { vi.restoreAllMocks(); });

describe('generated guest gamer tags', () => {
  it('are valid Anon tags with five digits that pass the name filter', () => {
    for (let index = 0; index < 500; index++) {
      const tag = randomGuestTag();
      expect(tag).toMatch(/^Anon-\d{5}$/);
      expect(isAnonGuestTag(tag)).toBe(true);
    }
  });

  it('zero-pads the whole range', () => {
    draws(7);
    expect(randomGuestTag()).toBe('Anon-00007');
    draws(4_294_967_295);
    expect(randomGuestTag()).toBe('Anon-67295');
  });

  it('draws again when the digits read as a blocked word', () => {
    expect(isAnonGuestTag('Anon-45500')).toBe(false);
    const random = draws(45_500, 12_345);
    expect(randomGuestTag()).toBe('Anon-12345');
    expect(random).toHaveBeenCalledTimes(2);
  });

  it('falls back to a clean tag rather than looping forever', () => {
    draws(...Array.from({ length: 20 }, () => 45_500));
    expect(randomGuestTag()).toBe('Anon-00000');
  });

});
