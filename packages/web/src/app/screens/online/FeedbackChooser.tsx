import { translate, translateLabel } from '@/i18n';
import { useEffect, useEffectEvent, useRef, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { LOBBY_FEEDBACK_PRESETS, type LobbyFeedbackPreset } from '@neonfall/core/net';
import { LOBBY_FEEDBACK_LABELS } from '../../format';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import overlayStyles from '../../hud/Overlay.module.css';
import styles from './FeedbackChooser.module.css';

/** A held Enter or Space must not send one preset after another. */
export function preventRepeatedFeedback(event: KeyboardEvent<HTMLElement>): void {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
}

/** The Say presets dialog, shared by the lobby and online Tactics. */
export function FeedbackChooser({ allowed, canSend, onSend, onClose }: {
  allowed: boolean; canSend: boolean; onSend: (preset: LobbyFeedbackPreset) => boolean; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = () => { dialog.current?.close(); onClose(); };
  const invalidate = useEffectEvent(close);
  const menuRef = useMenuNavigation({ id: 'lobby-feedback', priority: 30, onBack: close, onMenu: close });
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    preventRepeatedFeedback(event);
    if (event.key === 'Escape') event.stopPropagation();
    if (event.key !== 'Tab') return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const first = buttons[0];
    const last = buttons.at(-1);
    const target = event.shiftKey && document.activeElement === first ? last
      : !event.shiftKey && document.activeElement === last ? first : null;
    if (target) { event.preventDefault(); target.focus(); }
  };
  useEffect(() => {
    if (!allowed) { invalidate(); return; }
    const element = dialog.current;
    element?.showModal();
    (element?.querySelector<HTMLButtonElement>('[data-pad-initial]:not(:disabled)') ?? element?.querySelector<HTMLButtonElement>('button'))?.focus();
    return () => element?.close();
  }, [allowed]);
  return <dialog ref={dialog} className={`${overlayStyles.confirmation} ${styles.dialog}`}
    aria-labelledby="feedback-title" onKeyDown={onKeyDown}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close(); }}>
    <div ref={menuRef}>
      <div className={styles.heading}>
        <h2 id="feedback-title">{translate('Say')}</h2>
        <button type="button" className={styles.close} aria-label={translate('Close')} title={translate('Close')} onClick={close}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.presets}>
        {LOBBY_FEEDBACK_PRESETS.map((preset, index) => <button key={preset} type="button"
          data-pad-initial={index === 0 ? true : undefined} className={styles.preset} disabled={!allowed || !canSend}
          onClick={() => { if (allowed && canSend && onSend(preset)) close(); }}>
          {translateLabel(LOBBY_FEEDBACK_LABELS[preset])}
        </button>)}
      </div>
      <span className={styles.cooldown} role="status">{canSend ? '' : translate('Wait a moment...')}</span>
    </div>
  </dialog>;
}
