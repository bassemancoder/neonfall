import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { History, Play } from 'lucide-react';
import { DEFAULT_CHILL_LEVEL, MAX_CHILL_LEVEL, MIN_CHILL_LEVEL } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import { CHILL_CATEGORIES, type ChillCategory } from './chillStats';
import { chillCategoryLabel, chillOwnerLabel, formatScore, formatTime, modeLabel } from '../format';
import { loadChillStats } from '../persistence';
import { useMenuNavigation } from '../menu/useMenuNavigation';
import { LeaderboardIndicator } from '../scores/LeaderboardIndicator';
import { unranked } from '../scores/leaderboardEligibility';
import { getLanguage, translate } from '@/i18n';
import styles from './ChillMenu.module.css';

export function adjustChillLevel(element: HTMLElement, direction: number, onChange: (level: number) => void): boolean {
  if (!(element instanceof HTMLInputElement) || !element.hasAttribute('data-chill-level') || element.disabled) return false;
  onChange(Math.max(MIN_CHILL_LEVEL, Math.min(MAX_CHILL_LEVEL, Number(element.value) + direction)));
  return true;
}

export function ChillLevel({ level, onChange, disabled = false, commitOnRelease = false, revision = 0, solo = false }: {
  level: number; onChange: (level: number) => void; disabled?: boolean; commitOnRelease?: boolean; revision?: number; solo?: boolean;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const editing = useRef<{ kind: 'pointer' | 'keyboard'; cancelled: boolean } | null>(null);
  useLayoutEffect(() => {
    if (editing.current === null) return;
    editing.current.cancelled = true;
    setDraft(null);
  }, [level, disabled, revision]);
  const begin = (kind: 'pointer' | 'keyboard') => {
    if (!commitOnRelease || disabled || editing.current !== null) return;
    editing.current = { kind, cancelled: false };
    setDraft(level);
  };
  const cancel = () => {
    editing.current = null;
    setDraft(null);
  };
  const commit = (input: HTMLInputElement) => {
    const gesture = editing.current;
    if (gesture === null) return;
    const value = Number(input.value);
    cancel();
    if (!gesture.cancelled && !disabled && value !== level) onChange(value);
  };
  const displayed = disabled ? level : draft ?? level;
  return <label className={styles.level}>
    <span>{translate('Level')} <output>{displayed}</output></span>
    <input type="range" data-chill-level aria-label={translate('{{mode}} level', { mode: modeLabel('chill', solo) })} min={MIN_CHILL_LEVEL} max={MAX_CHILL_LEVEL}
      step={1} value={displayed} disabled={disabled}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        begin('pointer');
        if (editing.current?.kind === 'pointer') event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerUp={(event) => { if (editing.current?.kind === 'pointer') commit(event.currentTarget); }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onKeyDown={(event) => {
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) begin('keyboard');
      }}
      onKeyUp={(event) => { if (editing.current?.kind === 'keyboard') commit(event.currentTarget); }}
      onBlur={(event) => commit(event.currentTarget)}
      onChange={(event) => {
        const value = Number(event.currentTarget.value);
        if (editing.current !== null) {
          if (!editing.current.cancelled) setDraft(value);
        } else onChange(value);
      }} />
  </label>;
}

export function ChillRecordsButton({
  category = 'solo', blockGeometry = 'planar',
}: { category?: ChillCategory; blockGeometry?: BlockGeometry }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={opener} type="button" className={styles.button} onClick={() => setOpen(true)}><History size={18} aria-hidden="true" />{translate('Local records')}</button>
    {open && <ChillDialog initialCategory={category} blockGeometry={blockGeometry}
      onClose={() => { setOpen(false); opener.current?.focus(); }} />}
  </>;
}

export function ChillDialog({ onClose, onStart, initialCategory = 'solo', blockGeometry = 'planar' }: {
  onClose: () => void; onStart?: (level: number) => void; initialCategory?: ChillCategory;
  blockGeometry?: BlockGeometry;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const recordsButton = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  const [view, setView] = useState<'setup' | 'records'>(onStart ? 'setup' : 'records');
  const [level, setLevel] = useState(DEFAULT_CHILL_LEVEL);
  const [category, setCategory] = useState(initialCategory);
  const [stats] = useState(loadChillStats);
  const close = () => { dialog.current?.close(); onClose(); };
  const back = () => {
    if (view === 'records' && onStart) { returning.current = true; setView('setup'); }
    else close();
  };
  const menu = useMenuNavigation({
    id: `chill-${view}`, priority: 20, onBack: back, onMenu: back,
    onAdjust: (element, direction) => {
      if (adjustChillLevel(element, direction, setLevel)) return true;
      if (!element.hasAttribute('data-chill-category')) return false;
      setCategory(CHILL_CATEGORIES[Math.max(0, Math.min(CHILL_CATEGORIES.length - 1, CHILL_CATEGORIES.indexOf(category) + direction))]);
      return true;
    },
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (view === 'setup' && returning.current) {
      recordsButton.current?.focus();
      returning.current = false;
    } else dialog.current?.querySelector<HTMLElement>('input, select')?.focus();
  }, [view]);
  const best = blockGeometry === 'projected3d' ? stats.geometryBests?.[category] : stats.bests[category];
  const history = blockGeometry === 'projected3d'
    ? stats.geometryHistory?.[category] ?? []
    : stats.history[category] ?? [];
  const label = modeLabel('chill', view === 'setup' || category === 'solo');
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="chill-dialog-title"
    onCancel={(event) => { event.preventDefault(); back(); }}>
    <div ref={menu} className={styles.content}>
      <h2 id="chill-dialog-title" data-leaderboard-anchor aria-describedby={view === 'setup' ? 'practice-eligibility' : undefined}>
        {view === 'setup' ? label : translate('{{mode}} records', { mode: label })}
        {view === 'setup' && <LeaderboardIndicator eligibility={unranked('Practice has device-local records only.')} id="practice-eligibility" />}
      </h2>
      {view === 'setup' ? <>
        <ChillLevel level={level} onChange={setLevel} solo />
        <button ref={recordsButton} type="button" className={styles.button} onClick={() => setView('records')}><History size={18} aria-hidden="true" />{translate('Local records')}</button>
        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={close}>{translate('Cancel')}</button>
          <button type="button" className={`${styles.button} ${styles.primary}`} onClick={() => onStart?.(level)}><Play size={18} aria-hidden="true" />{translate('Start')}</button>
        </div>
      </> : <>
        <label className={styles.category}>{translate('Match type')}
          <select data-chill-category aria-label={translate('{{mode}} record type', { mode: label })} value={category}
            onChange={(event) => setCategory(event.currentTarget.value as ChillCategory)}>
            {CHILL_CATEGORIES.map((value) => <option key={value} value={value}>{chillCategoryLabel(value)}</option>)}
          </select>
        </label>
        {best && <p className={styles.best}>{translate('Best')} <strong>{formatScore(best.score)}</strong><span>{translate('Level {{level}}', { level: best.level })} | {chillOwnerLabel(best)}</span></p>}
        <ol className={styles.history} aria-label={translate('Recent {{mode}} games', { mode: label })} tabIndex={0} data-pad-scroll>
          {history.map((record) => <li key={record.id}>
            <div className={styles.recordHeading}><strong>{formatScore(record.score)}</strong><time dateTime={new Date(record.at).toISOString()}>{new Date(record.at).toLocaleDateString(getLanguage())}</time></div>
            <p>{translate('Level {{level}}', { level: record.level })} | {translate(record.source === 'local' ? 'Local' : 'Online')} | {chillOwnerLabel(record)}</p>
            <p>{translate('lineCount', { count: record.lines })} | {formatTime(record.elapsedTicks)} | {translate('playerCount', { count: record.playerCount })}{record.botCount > 0 ? ` | ${record.botCount} CPU` : ''}{record.substituteAssisted ? ` | ${translate('CPU substitute used')}` : ''}</p>
          </li>)}
        </ol>
        {history.length === 0 && <p className={styles.empty}>{translate('No local records yet.')}</p>}
        <button type="button" className={styles.button} onClick={back}>{translate(onStart ? 'Back' : 'Close')}</button>
      </>}
    </div>
  </dialog>;
}