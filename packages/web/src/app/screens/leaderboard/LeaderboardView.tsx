import { translate, translateLabel } from '@/i18n';
import type { ReactNode, Ref } from 'react';
import { ChevronDown } from 'lucide-react';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import type { ControlType, DailyRankedEntry, LeaderboardScope } from '@neonfall/core/net';
import { LeaderboardTable, type LeaderboardRow } from './LeaderboardTable';
import styles from './LeaderboardScreen.module.css';

export interface LeaderboardFilters {
  controlType: ControlType | 'all';
  blockGeometry?: BlockGeometry | 'all';
}

export function filterLeaderboardEntries<Entry extends LeaderboardRow>(entries: Entry[], filters?: LeaderboardFilters): Entry[] {
  if (!filters) return entries;
  return entries.filter((entry) =>
    (filters.controlType === 'all' || entry.controlType === filters.controlType) &&
    ((filters.blockGeometry ?? 'all') === 'all' || (entry.blockGeometry ?? 'planar') === filters.blockGeometry));
}

export function selectDailyPersonalEntry(
  entries: readonly DailyRankedEntry[], controlType: LeaderboardFilters['controlType'],
): DailyRankedEntry | null {
  return entries.reduce<DailyRankedEntry | null>((best, entry) =>
    (controlType === 'all' || entry.controlType === controlType) && (!best || entry.rank < best.rank) ? entry : best, null);
}

export interface LeaderboardViewProps {
  entries: LeaderboardRow[];
  mode: GameModeId;
  scope?: LeaderboardScope;
  controls?: ReactNode;
  filterControls?: ReactNode;
  loading?: boolean;
  loadingMessage?: string;
  error?: ReactNode;
  emptyMessage?: string;
  showSource?: boolean;
  filtering?: {
    value: LeaderboardFilters;
    onChange: (filters: LeaderboardFilters) => void;
    includeGeometry?: boolean;
  };
  standingsRef?: Ref<HTMLDivElement>;
  standingsClassName?: string;
  onWatchLeader?: () => void;
}

export function LeaderboardView({ entries, mode, scope = 'solo', controls, filterControls, loading = false, error,
  loadingMessage = 'Loading\u2026', emptyMessage = 'No ranked results.', showSource = false, filtering,
  standingsRef, standingsClassName, onWatchLeader,
}: LeaderboardViewProps) {
  const visible = filterLeaderboardEntries(entries, filtering?.value);
  const watch = visible.some((entry) => entry.rank === 1 && entry.replayId) ? onWatchLeader : undefined;
  const includeGeometry = filtering?.includeGeometry !== false;
  return <>
    {controls}
    {(filterControls || filtering) && <div className={`${styles.filters} ${filterControls && filtering ? styles.filtersWithControls : ''} ${includeGeometry ? '' : styles.inputOnly}`}>
      {filterControls && <div className={styles.primaryFilter}>{filterControls}</div>}
      {filtering && <>
      <label className={styles.filter}>
        <span>{translate('Input')}</span>
        <span className={styles.selectField}>
          <select name="controlFilter" aria-label={translate('Input')} value={filtering.value.controlType}
            onChange={(event) => filtering.onChange({ ...filtering.value, controlType: event.currentTarget.value as LeaderboardFilters['controlType'] })}>
            <option value="all">{translate('All')}</option>
            <option value="keyboard">{translate('Keyboard')}</option>
            <option value="touch">{translate('Touch')}</option>
            <option value="gamepad">{translate('Controller')}</option>
            <option value="unknown">{translate('Unknown')}</option>
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </span>
      </label>
      {includeGeometry && <label className={styles.filter}>
        <span>{translate('Geometry')}</span>
        <span className={styles.selectField}>
          <select name="geometryFilter" aria-label={translate('Geometry')} value={filtering.value.blockGeometry ?? 'all'}
            onChange={(event) => filtering.onChange({
              ...filtering.value,
              blockGeometry: event.currentTarget.value as NonNullable<LeaderboardFilters['blockGeometry']>,
            })}>
            <option value="all">{translate('All')}</option>
            <option value="planar">{translate('2D')}</option>
            <option value="projected3d">{translate('Projected 3D')}</option>
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </span>
      </label>}
      </>}
    </div>}
    <div ref={standingsRef} className={`${styles.panel} ${standingsClassName ?? ''}`} tabIndex={0} data-pad-scroll aria-busy={loading}>
      {loading ? <p className={styles.note} role="status">{translateLabel(loadingMessage)}</p>
        : error ? <div className={styles.note} role="status">{typeof error === 'string' ? translateLabel(error) : error}</div>
          : visible.length === 0 ? <p className={styles.note} role="status">
            {entries.length === 0 ? translateLabel(emptyMessage) : translate('No results match these filters.')}
          </p>
            : <LeaderboardTable entries={visible} mode={mode} scope={scope} showSource={showSource}
              showGeometry={includeGeometry}
              {...(watch ? { onWatchLeader: watch } : {})} />}
    </div>
  </>;
}