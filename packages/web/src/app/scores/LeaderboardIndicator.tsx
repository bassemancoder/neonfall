import { useCallback, useSyncExternalStore } from 'react';
import { CircleSlash, Trophy } from 'lucide-react';
import type { MatchConfig } from '@neonfall/core/game';
import { accountStore } from '@/net/account';
import { getConnectivity, subscribeConnectivity } from '@/net/connectivity';
import { runLeaderboardEligibility, type EligibilityOptions, type LeaderboardEligibility } from './leaderboardEligibility';
import type { ScoreRun } from './useScoreSubmission';
import styles from './LeaderboardIndicator.module.css';

export function useLeaderboardIdentity(): Pick<EligibilityOptions, 'online' | 'signedIn'> {
  const network = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const { account } = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  let signedIn = false;
  try { account?.require(); signedIn = account !== null; } catch { signedIn = false; }
  return { online: network.mode === 'online' && !network.signal.aborted, signedIn };
}

export function useRunLeaderboardEligibility(
  config: MatchConfig, run: ScoreRun | null, options: Pick<EligibilityOptions, 'closed'>,
): LeaderboardEligibility | null {
  const subscribe = useCallback((refresh: () => void) => {
    const signals = [run?.permission?.signal, run?.account?.signal];
    for (const signal of signals) signal?.addEventListener('abort', refresh);
    return () => { for (const signal of signals) signal?.removeEventListener('abort', refresh); };
  }, [run]);
  const getRevoked = useCallback(() => {
    if (run?.account) {
      try { run.account.require(); } catch { return true; }
    }
    return !!run?.permission?.signal.aborted;
  }, [run]);
  const revoked = useSyncExternalStore(subscribe, getRevoked);
  return runLeaderboardEligibility(config, run, options, revoked);
}

export function LeaderboardIndicator({ eligibility, id }: { eligibility: LeaderboardEligibility | null; id: string }) {
  const Icon = eligibility?.eligible ? Trophy : CircleSlash;
  return <span className={styles.indicator} aria-hidden="true"
    data-leaderboard={eligibility ? eligibility.eligible ? 'eligible' : 'unranked' : undefined}>
    {eligibility && <>
      <Icon size={18} strokeWidth={1.75} />
      <span id={id} role="tooltip" className={styles.description}>{eligibility.description}</span>
    </>}
  </span>;
}