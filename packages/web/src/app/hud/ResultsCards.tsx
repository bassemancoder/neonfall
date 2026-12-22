import { getLanguage, translate, translateLabel } from '@/i18n';
import { useEffect, useRef } from 'react';
import { TICKS_PER_SECOND } from '@neonfall/core/engine/constants';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { ClearCounts } from '@neonfall/core/engine/types';
import type { MatchMode, MatchOutcome, PlayerResult } from '@neonfall/core/game';
import { formatScore, formatTime } from '../format';
import type { BestRecord } from '../persistence';
import { displayGamerTag, PlayerTag, useTagIdentities } from '../account/gamerTagIdentity';
import styles from './ResultsCards.module.css';

interface ResultsCardsProps {
  outcome: MatchOutcome;
  matchMode: MatchMode;
  mode: GameModeId;
  best: BestRecord | null;
  showBest: boolean;
  localPlayerId?: string | null;
  activeIndex: number;
  onSelect: (index: number) => void;
}

interface StatRow {
  label: string;
  value: (result: PlayerResult) => string;
}

const CLEAR_ROWS: Array<{ key: keyof ClearCounts; label: string; optional?: boolean }> = [
  { key: 'singles', label: 'Singles' },
  { key: 'doubles', label: 'Doubles' },
  { key: 'triples', label: 'Triples' },
  { key: 'fourLineClears', label: '4-line clears' },
  { key: 'tSpins', label: 'T-spins', optional: true },
  { key: 'tSpinSingles', label: 'T-spin singles', optional: true },
  { key: 'tSpinDoubles', label: 'T-spin doubles', optional: true },
  { key: 'tSpinTriples', label: 'T-spin triples', optional: true },
  { key: 'perfectClears', label: 'Perfect clears', optional: true },
  { key: 'maxCombo', label: 'Best combo' },
  { key: 'maxBackToBack', label: 'Best back to back' },
  { key: 'holds', label: 'Holds' },
  { key: 'powersFired', label: 'Powers fired', optional: true },
];

function ratio(value: number, total: number, digits = 2): string {
  return (total > 0 ? value / total : 0).toLocaleString(getLanguage(), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });
}

/** Older online shards do not publish these counters; absence is not a zero total. */
function garbageTotal(value: number | undefined): string {
  return value === undefined ? translate('Unavailable') : formatScore(value);
}

export function ResultsCards({
  outcome,
  matchMode,
  mode,
  best,
  showBest,
  localPlayerId = null,
  activeIndex,
  onSelect,
}: ResultsCardsProps) {
  const { winnerId } = outcome;
  const results = [...outcome.results].sort(
    (left, right) =>
      Number(right.playerId === localPlayerId) - Number(left.playerId === localPlayerId),
  );
  const teamWar = matchMode === 'teamWar';
  const coop = matchMode === 'coop' || teamWar;
  const versus = matchMode === 'versus' || matchMode === 'versusWar' || teamWar;
  const scroll = useRef<HTMLDivElement>(null);
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
  const identities = useTagIdentities();
  const result = results[activeIndex];
  const team = outcome.teams?.find((entry) => entry.boardId === result?.boardId);
  const winningPlayer = teamWar ? result?.boardId === outcome.winnerTeamId : result?.playerId === winnerId && !coop;
  useEffect(() => {
    scroll.current?.scrollTo({ top: 0 });
    swipe.current = null;
  }, [result?.playerId]);

  const select = (index: number) => onSelect(Math.max(0, Math.min(results.length - 1, index)));
  const rows: StatRow[] = [
    { label: 'Score', value: (result) => formatScore(result.score) },
    { label: 'Time', value: (result) => formatTime(result.elapsedTicks) },
    { label: 'Lines', value: (result) => formatScore(result.lines) },
    { label: 'Level', value: (result) => String(result.level) },
    { label: 'Pieces', value: (result) => formatScore(result.piecesPlaced) },
    {
      label: 'Pieces / sec',
      value: (result) => ratio(result.piecesPlaced, result.elapsedTicks / TICKS_PER_SECOND),
    },
  ];
  const details: StatRow[] = [
    { label: 'Lines / piece', value: (result) => ratio(result.lines, result.piecesPlaced) },
    { label: 'Lines / sec', value: (result) => ratio(result.lines, result.elapsedTicks / TICKS_PER_SECOND) },
  ];
  if (versus) {
    details.unshift({ label: teamWar ? 'Team rank' : 'Rank', value: (result) => String(result.rank) });
    details.push(
      { label: teamWar ? 'Team lines sent' : 'Total lines sent', value: (result) => garbageTotal(result.garbageSent) },
      { label: teamWar ? 'Team lines received' : 'Total lines received', value: (result) => garbageTotal(result.garbageReceived) },
    );
  }
  if (matchMode === 'versusWar' || teamWar) {
    details.push({
      label: 'Attack / min',
      value: (result) => ratio(result.attackSent, result.elapsedTicks / (TICKS_PER_SECOND * 60), 1),
    });
  }
  if (showBest && results.length === 1) {
    rows.push({
      label: 'Best',
      value: () =>
        best ? (mode === 'sprint' ? formatTime(best.elapsedTicks) : formatScore(best.score)) : '-',
    });
  }

  const clears = CLEAR_ROWS.filter(
    ({ key, optional }) => !optional || (result && result.clears[key] > 0),
  );

  if (!result) return null;

  return (
    <>
      {results.length > 1 && (
        <div className={styles.picker} role="group" aria-label={translate('Choose player')}>
          <button
            type="button"
            aria-label={translate('Previous player')}
            disabled={activeIndex === 0}
            onClick={() => select(activeIndex - 1)}
          >{translate('Previous')}</button>
          <span aria-live="polite" aria-atomic="true" aria-label={translate('Selected player')}>
            {activeIndex + 1} / {results.length}
          </span>
          <button
            type="button"
            aria-label={translate('Next player')}
            disabled={activeIndex === results.length - 1}
            onClick={() => select(activeIndex + 1)}
          >{translate('Next')}</button>
        </div>
      )}
      <div
        ref={scroll}
        className={styles.scroll}
        role="region"
        aria-label={translate('Player statistics')}
        tabIndex={0}
        data-pad-scroll
        data-pad-initial
        data-results-scroll
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          select(activeIndex + (event.key === 'ArrowLeft' ? -1 : 1));
        }}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerCancel={() => {
          swipe.current = null;
        }}
        onPointerUp={(event) => {
          const start = swipe.current;
          swipe.current = null;
          if (!start || start.id !== event.pointerId) return;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.25) {
            select(activeIndex + (dx < 0 ? 1 : -1));
          }
        }}
      >
        <article aria-label={translate('{{name}} statistics', { name: displayGamerTag(result.name, identities?.get(result.playerId)) })}>
          <header className={styles.header}>
            <h3 className={winningPlayer ? styles.winner : undefined}>
              <PlayerTag name={result.name} playerId={result.playerId} />
            </h3>
            <div className={styles.badges}>
              {team && <span>{translateLabel(team.name)}</span>}
              {result.playerId === localPlayerId && <span className={styles.you}>{translate('You')}</span>}
              {winningPlayer && (
                <span className={styles.winner}>{translate('Winner')}</span>
              )}
            </div>
          </header>
          <dl className={styles.summary}>
            {rows.map(({ label, value }) => (
              <div key={label}>
                <dt>{translateLabel(label)}</dt>
                <dd>{value(result)}</dd>
              </div>
            ))}
          </dl>
          <dl className={styles.details}>
            {details.map(({ label, value }) => (
              <div key={label}>
                <dt>{translateLabel(label)}</dt>
                <dd>{value(result)}</dd>
              </div>
            ))}
          </dl>
          <h4 className={styles.section}>{coop ? translate('Shared board breakdown') : translate('Clear breakdown')}</h4>
          <dl className={styles.details}>
            {clears.map(({ key, label }) => (
              <div key={key}>
                <dt>{translateLabel(label)}</dt>
                <dd>{formatScore(result.clears[key])}</dd>
              </div>
            ))}
          </dl>
        </article>
      </div>
    </>
  );
}
