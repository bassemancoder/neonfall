import { useEffect, useRef } from 'react';
import { translate } from '@/i18n';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import overlayStyles from '../../hud/Overlay.module.css';
import styles from './SettingsScreen.module.css';

/**
 * A modal Cancel/confirm choice that starts on Cancel. The dialog closes before focus
 * returns behind it, since a modal dialog keeps the page inert while it is open.
 */
export function ConfirmationDialog({ id, title, message, alert, confirmLabel, busy = false, onCancel, onConfirm }: {
  id: string;
  title: string;
  message: string;
  alert?: string | null;
  confirmLabel: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (close: () => void) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const close = () => dialog.current?.close();
  const cancel = () => {
    if (busy) return;
    close();
    onCancel();
  };
  const menuRef = useMenuNavigation({ id, priority: 30, onBack: cancel, onMenu: cancel });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    cancelButton.current?.focus();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className={overlayStyles.confirmation}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-warning`}
      onCancel={(event) => { event.preventDefault(); cancel(); }}
    >
      {/* Buttons stay enabled while busy so focus is not dropped to the page behind the dialog. */}
      <div ref={menuRef} aria-busy={busy || undefined}>
        <h2 id={`${id}-title`}>{title}</h2>
        <p id={`${id}-warning`}>{message}</p>
        {alert && <p role="alert">{alert}</p>}
        <div className={styles.actions}>
          <button ref={cancelButton} type="button" data-pad-initial className={styles.button}
            aria-disabled={busy || undefined} onClick={cancel}>{translate('Cancel')}</button>
          <button type="button" className={`${styles.button} ${styles.secondary}`}
            aria-disabled={busy || undefined} onClick={() => { if (!busy) onConfirm(close); }}>{confirmLabel}</button>
        </div>
      </div>
    </dialog>
  );
}
