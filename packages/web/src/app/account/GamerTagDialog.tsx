import { useEffect, useRef, useState } from 'react';
import { gamerTagProblem, MAX_GAMER_TAG_LENGTH, MIN_GAMER_TAG_LENGTH } from '@neonfall/core/net/account';
import { translate } from '@/i18n';
import { accountStore, type GamerTagChoice } from '@/net/account';
import { useMenuNavigation } from '../menu/useMenuNavigation';
import styles from './GamerTagDialog.module.css';

function problemText(tag: string, choice: GamerTagChoice): string | null {
  if (choice.problem === 'taken') return translate('That gamer tag is taken. Try another one.');
  if (choice.problem === 'unavailable') return translate('Could not save your gamer tag. Try again in a moment.');
  if (tag.trim() && gamerTagProblem(tag.trim()) === null && choice.problem === 'invalid') return translate('Please choose another gamer tag.');
  return gamerTagRuleText(tag);
}

/** Why a typed gamer tag breaks the shared rules, or null when it follows them (or is still empty). */
export function gamerTagRuleText(tag: string): string | null {
  const trimmed = tag.trim();
  if (!trimmed) return null;
  const problem = gamerTagProblem(trimmed);
  if (problem === 'blocked') return translate('Please choose another gamer tag.');
  if (problem) return translate('Use {{min}} to {{max}} letters, digits, _ or -.', { min: MIN_GAMER_TAG_LENGTH, max: MAX_GAMER_TAG_LENGTH });
  return null;
}

/** A new account names itself once, before its first session exists; Cancel leaves the player a guest. */
export function GamerTagDialog({ choice }: { choice: GamerTagChoice }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [tag, setTag] = useState('');
  const [attempted, setAttempted] = useState('');
  const cancel = () => accountStore.cancel();
  const menu = useMenuNavigation({ id: 'gamer-tag', priority: 30, onBack: cancel, onMenu: cancel });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    input.current?.focus();
    return () => element?.close();
  }, []);
  const trimmed = tag.trim();
  const shown = trimmed === attempted ? choice : { ...choice, problem: null };
  const message = problemText(tag, shown);
  const valid = gamerTagProblem(trimmed) === null;
  return (
    <dialog ref={dialog} className={styles.dialog} aria-labelledby="gamer-tag-title" aria-describedby="gamer-tag-help"
      data-gamer-tag-dialog onCancel={(event) => { event.preventDefault(); cancel(); }}>
      <div ref={menu}><form onSubmit={(event) => {
        event.preventDefault();
        if (!valid || choice.claiming) return;
        setAttempted(trimmed);
        accountStore.chooseGamerTag(trimmed);
      }}>
        <h2 id="gamer-tag-title">{translate('Choose your gamer tag')}</h2>
        <p id="gamer-tag-help">{translate('Other players see your gamer tag instead of your name. It must be unique and cannot be changed later.')}
          {' '}{translate('Do not include private information in your gamer tag.')}</p>
        <label htmlFor="gamer-tag">{translate('Gamer tag')}</label>
        <input ref={input} id="gamer-tag" value={tag} maxLength={MAX_GAMER_TAG_LENGTH} autoComplete="off" spellCheck={false}
          autoCapitalize="off" aria-invalid={message !== null} aria-describedby={message ? 'gamer-tag-error' : undefined}
          onChange={(event) => setTag(event.target.value)} />
        {message && <p id="gamer-tag-error" role="alert">{message}</p>}
        <div className={styles.actions}>
          <button type="button" onClick={cancel}>{translate('Cancel')}</button>
          <button type="submit" disabled={!valid || choice.claiming}>
            {translate(choice.claiming ? 'Saving…' : 'Save gamer tag')}
          </button>
        </div>
      </form></div>
    </dialog>
  );
}
