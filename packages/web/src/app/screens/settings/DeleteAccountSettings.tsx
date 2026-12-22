import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { translate } from '@/i18n';
import { accountStore } from '@/net/account';
import { getConnectivity, onlinePermission, subscribeConnectivity } from '@/net/connectivity';
import { deleteAccount } from '@/net/leaderboard';
import { ConfirmationDialog } from './ConfirmationDialog';
import styles from './SettingsScreen.module.css';

/** Only a signed-in account has data to delete, so guests never see this group. */
export function DeleteAccountSettings({ onDialog }: { onDialog: (open: boolean) => void }) {
  const { account } = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const network = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLParagraphElement>(null);
  const request = useRef<AbortController | null>(null);

  const show = (open: boolean) => {
    setConfirming(open);
    onDialog(open);
  };

  useEffect(() => () => {
    request.current?.abort();
    onDialog(false);
  }, []);

  // Signing out or going Offline mid-dialog removes the choice rather than stranding it.
  useEffect(() => {
    if (confirming && (!account || network.mode !== 'online')) {
      request.current?.abort();
      setBusy(false);
      show(false);
    }
  }, [account, network.mode]);

  useEffect(() => {
    if (deleted) done.current?.focus();
  }, [deleted]);

  if (!account) {
    return deleted ? (
      <p ref={done} tabIndex={-1} className={styles.help} role="status" data-account-deleted>
        {translate('Your account has been deleted and you are signed out.')}
      </p>
    ) : null;
  }
  const offline = network.mode !== 'online';

  const confirm = async (close: () => void) => {
    const permission = onlinePermission();
    if (!permission) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailure(null);
    const result = await deleteAccount({ account, permission, signal: controller.signal });
    if (controller.signal.aborted && result.state !== 'deleted') return;
    setBusy(false);
    if (result.state === 'deleted') {
      close();
      show(false);
      setDeleted(true);
      accountStore.forgetDeleted(account);
      return;
    }
    if (result.state === 'cancelled') {
      close();
      show(false);
      button.current?.focus();
      return;
    }
    setFailure(translate(result.state === 'signedOut' ? 'Sign in again to delete your account.'
      : result.state === 'registered' ? 'You are entered in a tournament. Leave it, or wait until it is over, then try again.'
        : result.state === 'rateLimited' ? 'Please wait a moment before trying again.'
          : 'Could not delete your account. Try again in a moment.'));
  };

  return (
    <section className={styles.group} aria-labelledby="delete-account-label">
      <span id="delete-account-label" className={styles.label}>{translate('Account')}</span>
      <span className={styles.help}>
        {translate(offline ? 'Go online to delete your account.'
          : 'Delete your account: every leaderboard and Daily Challenge score saved for {{name}}, with its replay, your tournament rating and your gamer tag. Local stats on this device are not affected.',
        { name: account.leaderboardName })}
      </span>
      <button
        ref={button}
        type="button"
        data-delete-account
        disabled={offline}
        className={`${styles.button} ${styles.secondary} ${styles.inlineButton}`}
        onClick={() => {
          setFailure(null);
          show(true);
        }}
      >{translate('Delete my account')}</button>
      {confirming && (
        <ConfirmationDialog
          id="delete-account"
          title={translate('Delete your account?')}
          message={`${translate('This permanently deletes every leaderboard and Daily Challenge score saved for {{name}}, with its replay, and your tournament rating. Your gamer tag {{name}} is deleted too: anyone can then claim it, and you will be signed out. This cannot be undone.', { name: account.leaderboardName })} ${translate('Your achievements and Daily progress are also permanently deleted.')}`}
          alert={failure}
          busy={busy}
          confirmLabel={translate(busy ? 'Deleting…' : 'Delete account')}
          onCancel={() => {
            show(false);
            button.current?.focus();
          }}
          onConfirm={(close) => { void confirm(close); }}
        />
      )}
    </section>
  );
}
