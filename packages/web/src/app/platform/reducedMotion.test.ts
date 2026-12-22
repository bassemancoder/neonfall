import { afterEach, describe, expect, it, vi } from 'vitest';
import { prefersReducedMotion } from './reducedMotion';

describe('prefersReducedMotion', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { system: true, setting: 'system', reduced: true },
    { system: false, setting: 'system', reduced: false },
    { system: true, setting: 'off', reduced: false },
    { system: false, setting: 'off', reduced: false },
    { system: true, setting: 'on', reduced: true },
    { system: false, setting: 'on', reduced: true },
  ] as const)('$setting with the system preference $system reduces: $reduced', ({ system, setting, reduced }) => {
    const matchMedia = vi.fn(() => ({ matches: system }));
    vi.stubGlobal('window', { matchMedia });
    expect(prefersReducedMotion(setting)).toBe(reduced);
    if (setting === 'system') expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
    else expect(matchMedia).not.toHaveBeenCalled();
  });

  it('does not reduce motion without a window', () => {
    expect(prefersReducedMotion('system')).toBe(false);
  });
});
