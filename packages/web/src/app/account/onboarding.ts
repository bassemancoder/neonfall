/** The Go online dialog, with the error from a sign-in it started, if that failed. */
export interface Onboarding {
  readonly error: string | null;
}

/** Account sign-in states, as `accountStore` reports them. */
export type AccountStatus =
  'guest' | 'restoring' | 'signing-in' | 'choosing-tag' | 'signed-in' | 'signing-out' | 'unavailable';

/**
 * What the app does when the account status changes while online:
 * `persist` remembers Online for a sign-in started from Go online, `reopen` returns to Offline and
 * shows Go online again, `offline` returns to Offline, `keep` changes nothing.
 */
export type OnboardingStep = 'keep' | 'persist' | 'offline' | 'reopen';

export interface OnboardingInput {
  readonly online: boolean;
  /** The player has a guest gamer tag to fall back on. */
  readonly named: boolean;
  /** Sign-in was started from the Go online dialog and has not finished yet. */
  readonly pending: boolean;
  readonly previous: AccountStatus;
  readonly status: AccountStatus;
}

const settled = (status: AccountStatus) => status === 'guest' || status === 'unavailable';

export function onboardingStep({ online, named, pending, previous, status }: OnboardingInput): OnboardingStep {
  if (!online) return 'keep';
  if (pending) {
    if (status === 'signed-in') return 'persist';
    // A blocked popup fails inside the same click, so it never passes through an active state.
    if (status === 'unavailable' || (status === 'guest' && !settled(previous))) return 'reopen';
    return 'keep';
  }
  // Without a guest tag an ended account leaves nobody to be online as.
  if (!named && settled(status) && !settled(previous)) return 'offline';
  return 'keep';
}
