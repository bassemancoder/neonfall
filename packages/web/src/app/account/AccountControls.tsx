import { useEffect, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { LogIn, LogOut, X } from 'lucide-react';
import { accountStore } from '@/net/account';
import { getConnectivity, subscribeConnectivity } from '@/net/connectivity';
import { translate, translateLabel } from '@/i18n';
import { GamerTagDialog } from './GamerTagDialog';
import { GamerTag } from './GamerTag';
import styles from './AccountControls.module.css';

export function AccountLifetime() {
  useEffect(() => accountStore.mount(), []);
  return null;
}

let mountedControls = 0;

export function AccountControls({ onProfile }: { onProfile?: () => void }) {
  const account = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const network = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && accountStore.getSnapshot().status === 'signing-in')
        accountStore.cancel();
    };
    mountedControls++;
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('keydown', escape);
      mountedControls--;
      // Leaving the main view cancels sign-in, but an immediate remount (Strict Mode) is not leaving.
      queueMicrotask(() => {
        if (mountedControls > 0) return;
        const { status } = accountStore.getSnapshot();
        if (status === 'signing-in' || status === 'choosing-tag') accountStore.cancel();
      });
    };
  }, []);
  if (!accountStore.serverUrl || network.mode !== 'online') return null;
  const busy = account.status === 'signing-out';
  return (
    <div className={styles.controls}>
      {account.account ? (
        <>
          <GamerTag tag={account.account.leaderboardName} className={styles.gamerTag} aria-label={translate('Gamer tag')}
            {...(onProfile ? { onOpenProfile: onProfile } : {})} />
          <button
            type="button"
            className={styles.action}
            onClick={() => {
              void accountStore.signOut();
            }}
          >
            <LogOut size={14} aria-hidden="true" /> <span>{translate('Sign out')}</span>
          </button>
        </>
      ) : account.status === 'signing-in' || account.status === 'choosing-tag' ? (
        <button type="button" className={styles.action} onClick={() => accountStore.cancel()}>
          <X size={14} aria-hidden="true" /> <span>{translate('Cancel sign-in')}</span>
        </button>
      ) : (
        <button
          type="button"
          className={styles.action}
          disabled={busy}
          onClick={accountStore.signIn}
          aria-label={busy ? undefined : translate('Sign in with Google')}
          title={translate('Sign in with Google')}
        >
          <LogIn size={14} aria-hidden="true" />
          <span>
            {translate(account.status === 'signing-out' ? 'Signing out...' : 'Sign in')}
          </span>
        </button>
      )}
      {account.error && (
        <span className={styles.error} role="status">
          {translateLabel(account.error)}
        </span>
      )}
      {account.status === 'choosing-tag' && account.tagChoice &&
        createPortal(<GamerTagDialog choice={account.tagChoice} />, document.body)}
    </div>
  );
}
