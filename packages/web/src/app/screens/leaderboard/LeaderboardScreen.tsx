import { translate, translateLabel } from '@/i18n';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { RANKED_GAME_MODE_IDS, type RankedGameModeId as GameModeId } from '@neonfall/core/net';
import { isDailyMode, LEADERBOARD_SCOPES, leaderboardSupportsMode, type DailyLeaderboardPage, type DailyModeId, type LeaderboardPage, type LeaderboardScope } from '@neonfall/core/net';
import { fetchLeaderboard } from '@/net/leaderboard';
import { fetchDailyCatalog, fetchDailyLeaderboard } from '@/net/dailyChallenge';
import { accountStore } from '@/net/account';
import { getConnectivity, subscribeConnectivity } from '@/net/connectivity';
import { formatScore, LEADERBOARD_SCOPE_LABELS, MODE_LABELS } from '../../format';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { loadPlayerId } from '../../persistence';
import { LeaderboardView, selectDailyPersonalEntry, type LeaderboardFilters } from './LeaderboardView';
import styles from './LeaderboardScreen.module.css';

export const SCOPE_LABELS = LEADERBOARD_SCOPE_LABELS;

type LeaderboardMatchType = LeaderboardScope | 'dailyToday' | 'dailyYesterday';

export type LeaderboardBoard =
  | { kind: 'ordinary'; mode: GameModeId; scope: LeaderboardScope }
  | { kind: 'daily'; mode: DailyModeId; day: 'today' | 'yesterday' };

interface LeaderboardReplayState {
  filters: LeaderboardFilters;
  dailyMode: DailyModeId;
  replayId: string;
  scrollTop: number;
  standingsScrollTop: number;
  standingsScrollLeft: number;
}

export type LeaderboardReplaySelection = LeaderboardReplayState & (
  | Extract<LeaderboardBoard, { kind: 'ordinary' }>
  | (Extract<LeaderboardBoard, { kind: 'daily' }> & { date: string })
);

function matchTypeFor(board: LeaderboardBoard): LeaderboardMatchType {
  return board.kind === 'ordinary' ? board.scope : board.day === 'today' ? 'dailyToday' : 'dailyYesterday';
}

function boardFor(matchType: LeaderboardMatchType, mode: GameModeId): LeaderboardBoard {
  if (matchType === 'dailyToday' || matchType === 'dailyYesterday') {
    return { kind: 'daily', day: matchType === 'dailyToday' ? 'today' : 'yesterday', mode: isDailyMode(mode) ? mode : 'ultra' };
  }
  return { kind: 'ordinary', scope: matchType, mode: leaderboardSupportsMode(matchType, mode) ? mode : 'marathon' };
}

interface LeaderboardResult {
  board: LeaderboardBoard;
  page: LeaderboardPage | DailyLeaderboardPage | null;
  date: string | null;
  error: string | null;
}

export function LeaderboardScreen({ onBack, onReplay, initialBoard, returnTo }: {
  onBack: (dailyMode: DailyModeId) => void;
  onReplay: (selection: LeaderboardReplaySelection) => void;
  initialBoard?: LeaderboardBoard;
  returnTo?: LeaderboardReplaySelection;
}) {
  const network = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const [board, setBoard] = useState<LeaderboardBoard>(() => {
    const selected = returnTo ?? initialBoard;
    return selected ? boardFor(matchTypeFor(selected), selected.mode) : boardFor('solo', 'marathon');
  });
  const [filters, setFilters] = useState<LeaderboardFilters>(returnTo?.filters ?? {
    controlType: 'all', blockGeometry: 'all',
  });
  const dailyMode = useRef<DailyModeId>(returnTo?.dailyMode ?? (initialBoard?.kind === 'daily' ? initialBoard.mode : 'ultra'));
  const returnDate = useRef(returnTo?.kind === 'daily' ? returnTo.date : null);
  const restoreFocus = useRef(returnTo !== undefined);
  const mode = board.mode;
  const matchType = matchTypeFor(board);
  const modeControls = useRef<HTMLDivElement>(null);
  const scopeControl = useRef<HTMLSelectElement>(null);
  const changeBoard = (nextType: LeaderboardMatchType, nextMode = mode) => {
    const next = boardFor(nextType, nextMode);
    if (matchTypeFor(next) === matchType && next.mode === mode) return;
    if (next.kind === 'daily') dailyMode.current = next.mode;
    returnDate.current = null;
    restoreFocus.current = false;
    setBoard(next);
  };
  const back = () => onBack(dailyMode.current);
  const menuRef = useMenuNavigation({
    id: 'leaderboard', onBack: back,
    onAction: (action, element) => {
      if (!element) return false;
      const inModes = modeControls.current?.contains(element) === true;
      const horizontal = inModes && (action === 'left' || action === 'right');
      if (!horizontal && action !== 'up' && action !== 'down') return false;
      const selectedMode = modeControls.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
      const watchControl = standings.current?.querySelector<HTMLButtonElement>('[data-replay="rank"]');
      const controls: HTMLElement[] = horizontal ? [...modeControls.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        : [...(selectedMode ? [selectedMode] : []),
        ...(menuRef.current?.querySelectorAll<HTMLSelectElement>('select') ?? []),
        ...(watchControl ? [watchControl] : [])];
      const index = inModes && !horizontal ? 0 : controls.indexOf(element);
      if (index < 0) return false;
      const next = index + (action === 'down' || action === 'right' ? 1 : -1);
      const target = controls[horizontal ? Math.max(0, Math.min(controls.length - 1, next)) : next];
      if (!target) return false;
      document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
      target.dataset.padFocus = 'true';
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    },
    onAdjust: (element, direction) => {
      if (!(element instanceof HTMLSelectElement)) return false;
      const options = [...element.options].filter((option) => !option.disabled);
      const index = options.findIndex((option) => option.value === element.value);
      const next = options[Math.max(0, Math.min(options.length - 1, index + direction))];
      if (!next) return false;
      if (element.name === 'scope') changeBoard(next.value as LeaderboardMatchType);
      else if (element.name === 'controlFilter') setFilters({ ...filters, controlType: next.value as LeaderboardFilters['controlType'] });
      else if (element.name === 'geometryFilter') setFilters({
        ...filters, blockGeometry: next.value as NonNullable<LeaderboardFilters['blockGeometry']>,
      });
      else return false;
      return true;
    },
  });
  const standings = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<LeaderboardResult | null>(null);
  const [refresh, setRefresh] = useState(0);
  const identity = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const current = result?.board === board ? result : null;
  const page = current?.page ?? null;
  const dailyPage = page && 'date' in page ? page : null;
  const personal = selectDailyPersonalEntry(dailyPage?.own ?? [], filters.controlType);
  const loading = current === null;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    let failures = 0;
    setResult(null);
    const update = async () => {
      if (pending || controller.signal.aborted || (board.kind === 'daily' && document.hidden)) return;
      if (timer !== undefined) clearTimeout(timer);
      pending = true;
      if (board.kind === 'ordinary') {
        const next = await fetchLeaderboard(board.mode, board.scope, { signal: controller.signal,
          ...(identity.account ? { account: identity.account } : { playerId: loadPlayerId() }),
        });
        if (!controller.signal.aborted) setResult({ board, page: next, date: null,
          error: next ? null : 'The leaderboard needs a connection. Your runs are still saved on this device.' });
        return;
      }
      const catalog = await fetchDailyCatalog({ signal: controller.signal });
      if (controller.signal.aborted) return;
      if (catalog && returnDate.current) {
        const day = catalog.yesterday === returnDate.current ? 'yesterday' : 'today';
        returnDate.current = null;
        if (day !== board.day) { setBoard({ ...board, day }); return; }
      }
      const measuredAt = performance.now();
      const date = catalog?.[board.day] ?? null;
      const next = date ? await fetchDailyLeaderboard(date, board.mode, { signal: controller.signal,
        ...(identity.account ? { account: identity.account } : {}),
      }) : null;
      if (controller.signal.aborted) return;
      setResult({ board, page: next, date,
        error: !catalog ? 'Daily challenges are unavailable.' : !next ? 'Standings are unavailable.' : null });
      failures = catalog && next ? 0 : failures + 1;
      pending = false;
      const untilReset = catalog ? (catalog.challenges[0]?.endsAt ?? Infinity) - catalog.serverNow - (performance.now() - measuredAt) : Infinity;
      timer = setTimeout(() => { void update(); }, Math.min(60000, 15000 * 2 ** Math.min(failures, 2), Math.max(1000, untilReset)));
    };
    const onVisible = () => { if (!document.hidden) void update(); };
    if (board.kind === 'daily') document.addEventListener('visibilitychange', onVisible);
    void update();

    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [board, identity.account, network.signal, refresh]);

  useEffect(() => {
    if (!returnTo || !restoreFocus.current || loading) return;
    restoreFocus.current = false;
    const sameLeader = page?.entries[0]?.replayId === returnTo.replayId &&
      (returnTo.kind === 'ordinary' || dailyPage?.date === returnTo.date);
    const target = (sameLeader ? standings.current?.querySelector<HTMLButtonElement>('[data-replay="rank"]') : null) ??
      scopeControl.current;
    if (menuRef.current) menuRef.current.scrollTop = returnTo.scrollTop;
    if (standings.current) {
      standings.current.scrollTop = returnTo.standingsScrollTop;
      standings.current.scrollLeft = returnTo.standingsScrollLeft;
    }
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [loading, page, dailyPage, returnTo, menuRef]);

  const entries = page?.entries ?? [];
  const leader = entries[0];
  const watch = () => {
    if (!leader?.replayId || network.mode !== 'online') return;
    const selection = { filters, dailyMode: dailyMode.current, replayId: leader.replayId, scrollTop: menuRef.current?.scrollTop ?? 0,
      standingsScrollTop: standings.current?.scrollTop ?? 0, standingsScrollLeft: standings.current?.scrollLeft ?? 0 };
    if (board.kind === 'ordinary') onReplay({ ...board, ...selection });
    else if (dailyPage) onReplay({ ...board, ...selection, date: dailyPage.date });
  };

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={back}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); back(); } }}>
      <div className={styles.inner}>
        <h1 className={styles.title}>{translate('Leaderboard')}</h1>

        <LeaderboardView entries={entries} mode={mode} scope={board.kind === 'ordinary' ? board.scope : 'solo'} loading={loading}
          showSource={board.kind === 'ordinary'}
          filtering={{ value: board.kind === 'daily' ? { ...filters, blockGeometry: 'all' } : filters,
            onChange: (next) => setFilters(board.kind === 'daily'
              ? { ...next, blockGeometry: filters.blockGeometry ?? 'all' } : next),
            includeGeometry: board.kind === 'ordinary' }} standingsRef={standings}
          {...(board.kind === 'daily' ? { standingsClassName: styles.dailyPanel } : {})}
          emptyMessage={board.kind === 'daily' ? 'No ranked results.' : mode === 'sprint' ? 'Nobody has set a time here yet.' : 'Nobody has set a score here yet.'}
          {...(current?.error ? { error: board.kind === 'daily' ? <div className={styles.refreshError}><span>{translateLabel(current.error)}</span>
            <button type="button" title={translate('Refresh daily challenge')} aria-label={translate('Refresh daily challenge')} onClick={() => {
              scopeControl.current?.focus({ preventScroll: true });
              setRefresh((value) => value + 1);
            }}>
              <RefreshCw size={18} aria-hidden="true" />
            </button>
          </div> : current.error } : {})}
          {...(leader?.replayId && network.mode === 'online' ? { onWatchLeader: watch } : {})}
          controls={<><div className={styles.modeChooser}>
            <span id="leaderboard-mode-label">{translate('Mode')}</span>
            <div ref={modeControls} className={styles.modeTabs} role="group" aria-labelledby="leaderboard-mode-label">
              {RANKED_GAME_MODE_IDS.map((id) => <button key={id} type="button" className={styles.modeTab}
                data-leaderboard-mode={id}
                aria-pressed={id === mode} data-pad-initial={id === mode || undefined}
                disabled={board.kind === 'daily' ? !isDailyMode(id) : !leaderboardSupportsMode(board.scope, id)} onClick={() => changeBoard(matchType, id)}>
                {translateLabel(MODE_LABELS[id])}
              </button>)}
            </div>
          </div>
          {board.kind === 'daily' && <>
            <div className={styles.dailyStatus}>
              <time dateTime={current?.date ?? undefined}>{current?.date ?? (loading ? translate('Loading date') : translate('Date unavailable'))}</time>
              <span>{board.day === 'today' ? translate('Live') : translate('Closed')}</span>
            </div>
            {identity.account && <dl className={styles.personal} aria-label={translate('Your daily standing')}>
              <div><dt>{translate('Your best')}</dt><dd>{loading ? translate('Loading...') : personal ? formatScore(personal.score) : current?.error ? translate('Unavailable') : translate('No ranked result')}</dd></div>
              <div><dt>{translate('Your rank')}</dt><dd>{personal ? `#${formatScore(personal.rank)}` : '-'}</dd></div>
            </dl>}
          </>}
          </>}
          filterControls={<label className={styles.filter}>
            <span>{translate('Match type')}</span>
            <span className={styles.selectField}>
              <select ref={scopeControl} name="scope" aria-label={translate('Match type')} value={matchType}
                onChange={(event) => changeBoard(event.currentTarget.value as LeaderboardMatchType)}>
                {LEADERBOARD_SCOPES.map((id) => <option key={id} value={id}>{translateLabel(SCOPE_LABELS[id])}</option>)}
                <option value="dailyToday">{translate('Daily Today')}</option>
                <option value="dailyYesterday">{translate('Daily Yesterday')}</option>
              </select>
              <ChevronDown size={16} aria-hidden="true" />
            </span>
          </label>} />

        {board.kind === 'ordinary' && <p className={styles.controlNote}>{translate('Controls shown are the most used by gameplay actions on the scoring board; shared wells count the whole team.')}</p>}

        <p className={styles.attribution} data-attribution>{translate('IP Geolocation by db-ip.com')}</p>

      </div>
    </MenuScreen>
  );
}
