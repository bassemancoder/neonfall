import { describe, expect, it } from 'vitest';
import { onboardingStep, type OnboardingInput } from './onboarding';

const base: OnboardingInput = { online: true, named: false, pending: false, previous: 'guest', status: 'guest' };

describe('Go online onboarding', () => {
  it('remembers Online once a sign-in started from Go online has an account', () => {
    expect(onboardingStep({ ...base, pending: true, previous: 'choosing-tag', status: 'signed-in' })).toBe('persist');
    expect(onboardingStep({ ...base, pending: true, named: true, previous: 'signing-in', status: 'signed-in' })).toBe('persist');
  });

  it('waits while the pending sign-in is still running', () => {
    for (const status of ['signing-in', 'choosing-tag'] as const)
      expect(onboardingStep({ ...base, pending: true, status })).toBe('keep');
    // Going online cancels any older attempt first, which reports guest before sign-in starts.
    expect(onboardingStep({ ...base, pending: true, previous: 'guest', status: 'guest' })).toBe('keep');
  });

  it('returns to the dialog when the pending sign-in is cancelled or fails, guest tag or not', () => {
    for (const named of [false, true]) {
      expect(onboardingStep({ ...base, named, pending: true, previous: 'signing-in', status: 'guest' })).toBe('reopen');
      expect(onboardingStep({ ...base, named, pending: true, previous: 'choosing-tag', status: 'guest' })).toBe('reopen');
      expect(onboardingStep({ ...base, named, pending: true, previous: 'signing-in', status: 'unavailable' })).toBe('reopen');
      // A blocked popup fails inside the click, before any active state is observed.
      expect(onboardingStep({ ...base, named, pending: true, previous: 'guest', status: 'unavailable' })).toBe('reopen');
    }
  });

  it('goes Offline when a player without a guest tag loses their account', () => {
    for (const previous of ['signed-in', 'signing-out', 'restoring', 'signing-in', 'choosing-tag'] as const) {
      expect(onboardingStep({ ...base, previous, status: 'guest' })).toBe('offline');
      expect(onboardingStep({ ...base, previous, status: 'unavailable' })).toBe('offline');
    }
  });

  it('keeps a guest-tagged player online and ignores settled states', () => {
    expect(onboardingStep({ ...base, named: true, previous: 'signed-in', status: 'guest' })).toBe('keep');
    expect(onboardingStep({ ...base, named: true, previous: 'signing-in', status: 'unavailable' })).toBe('keep');
    expect(onboardingStep({ ...base, previous: 'guest', status: 'guest' })).toBe('keep');
    expect(onboardingStep({ ...base, previous: 'guest', status: 'restoring' })).toBe('keep');
    expect(onboardingStep({ ...base, previous: 'restoring', status: 'signed-in' })).toBe('keep');
  });

  it('does nothing while Offline', () => {
    expect(onboardingStep({ ...base, online: false, pending: true, previous: 'signing-in', status: 'unavailable' })).toBe('keep');
    expect(onboardingStep({ ...base, online: false, previous: 'signed-in', status: 'guest' })).toBe('keep');
  });
});
