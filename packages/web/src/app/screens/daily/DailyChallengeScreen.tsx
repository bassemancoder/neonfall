import { translate, translateLabel } from '@/i18n';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CalendarDays, ListOrdered, Play, RefreshCw } from 'lucide-react';
import { DAILY_MODES, dailyMatchRequest, type DailyCatalog, type DailyModeId } from '@neonfall/core/net';
import { localMatchConfig } from '@neonfall/core/game';
import { accountStore } from '@/net/account';
import { getConnectivity, subscribeConnectivity } from '@/net/connectivity';
import { fetchDailyCatalog, type DailyAttempt } from '@/net/dailyChallenge';
import { dailyModeLength, dailyModeName, MODE_LABELS } from '../../format';
import { MenuScreen } from '../../menu/MenuScreen';
import { MenuHeader } from '../../menu/MenuHeader';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { LeaderboardIndicator, useLeaderboardIdentity } from '../../scores/LeaderboardIndicator';
import { leaderboardEligibility } from '../../scores/leaderboardEligibility';
import styles from './DailyChallengeScreen.module.css';

export function DailyChallengeScreen({ onBack, onStart, onLeaderboard, initialMode = 'ultra', focusLeaderboard = false }: {
  onBack: () => void;
  onStart: (attempt: DailyAttempt) => void;
  onLeaderboard: (mode: DailyModeId) => void;
  initialMode?: DailyModeId;
  focusLeaderboard?: boolean;
}) {
  const { account } = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const network = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const leaderboardIdentity = useLeaderboardIdentity();
  const [mode, setMode] = useState<DailyModeId>(initialMode);
  const [catalog, setCatalog] = useState<DailyCatalog | null>(null);
  const [clock, setClock] = useState<{ serverNow: number; measuredAt: number } | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [launching, setLaunching] = useState(false);
  const launch = useRef<AbortController | null>(null);
  const modeControls = useRef<HTMLDivElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const leaderboardButton = useRef<HTMLButtonElement>(null);
  const menuRef = useMenuNavigation({
    id: 'daily-challenge', onBack,
    onAction: (action, element) => {
      let target: HTMLElement | null = null;
      if (action === 'down' && element?.parentElement === modeControls.current) target = playButton.current;
      else if (element === playButton.current) {
        if (action === 'up') target = modeControls.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? null;
        if (action === 'down') target = leaderboardButton.current;
      } else if (action === 'up' && element === leaderboardButton.current) {
        target = playButton.current?.disabled ? modeControls.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? null : playButton.current;
      }
      if (!target || target.matches(':disabled')) return false;
      document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
      target.dataset.padFocus = 'true';
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    },
  });

  useEffect(() => {
    if (!focusLeaderboard || !leaderboardButton.current) return;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') leaderboardButton.current.dataset.padFocus = 'true';
    leaderboardButton.current.focus();
  }, [focusLeaderboard]);

  useEffect(() => () => launch.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    let failures = 0;
    setError(null);
    const update = async () => {
      if (pending || controller.signal.aborted || document.hidden) return;
      if (timer !== undefined) clearTimeout(timer);
      pending = true;
      const next = await fetchDailyCatalog({ signal: controller.signal });
      if (controller.signal.aborted) return;
      if (next) {
        setCatalog(next);
        setClock({ serverNow: next.serverNow, measuredAt: performance.now() });
      }
      setError(next ? null : 'Daily challenges are unavailable.');
      failures = next ? 0 : failures + 1;
      pending = false;
      timer = setTimeout(() => { void update(); }, Math.min(60000, 15000 * 2 ** Math.min(failures, 2)));
    };
    const onVisible = () => { if (!document.hidden) void update(); };
    document.addEventListener('visibilitychange', onVisible);
    void update();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [network.signal, refresh]);

  useEffect(() => {
    if (!clock || !catalog) return;
    const endsAt = catalog.challenges[0]?.endsAt ?? 0;
    let requested = false;
    const update = () => {
      const next = Math.max(0, endsAt - clock.serverNow - (performance.now() - clock.measuredAt));
      setRemaining(next);
      if (next === 0 && !requested) { requested = true; setRefresh((value) => value + 1); }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [clock, catalog]);

  const start = async () => {
    if (launching) return;
    launch.current?.abort();
    const controller = new AbortController();
    launch.current = controller;
    setLaunching(true);
    const latest = await fetchDailyCatalog({ signal: controller.signal });
    if (controller.signal.aborted) return;
    const challenge = latest?.challenges.find((candidate) => candidate.mode === mode);
    if (latest && challenge) onStart({ challenge, serverNow: latest.serverNow, measuredAt: performance.now() });
    else { setError('Daily challenges are unavailable.'); setLaunching(false); }
  };

  const challenge = catalog?.challenges.find((candidate) => candidate.mode === mode);
  const eligibility = challenge ? leaderboardEligibility(localMatchConfig(dailyMatchRequest(challenge)),
    { ...leaderboardIdentity, daily: true, closed: remaining <= 0 }) : null;
  const totalSeconds = Math.ceil(remaining / 1000);
  const countdown = [Math.floor(totalSeconds / 3600), Math.floor(totalSeconds / 60) % 60, totalSeconds % 60]
    .map((part) => String(part).padStart(2, '0')).join(':');

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onBack(); } }}>
      <div className={styles.inner}>
        <MenuHeader title={<><CalendarDays size={24} aria-hidden="true" />{translate('Daily Challenge')}</>}>
          {network.mode === 'online' && <p className={styles.identity}>{account?.leaderboardName ?? network.name}</p>}
        </MenuHeader>
        <section aria-label={translate('Play daily challenge')}>
          <div className={styles.schedule}>
            <time dateTime={catalog?.today}>{catalog?.today ?? translate('Loading date')}</time>
            <span>{translate('Resets in {{time}}', { time: countdown })}</span>
          </div>
          <p className={styles.reset}>00:00 EST (UTC-5)</p>
          <div ref={modeControls} className={styles.modes} role="group" aria-label={translate('Daily challenge mode')}>
            {DAILY_MODES.map((value) => <button key={value} type="button" aria-pressed={mode === value}
              data-pad-initial={!focusLeaderboard && value === initialMode || undefined} onClick={() => setMode(value)}>
              <span>{dailyModeName(value)}</span><small>{dailyModeLength(value)}</small>
            </button>)}
          </div>
          <button ref={playButton} type="button" className={styles.play} disabled={!catalog || remaining <= 0 || launching || network.mode !== 'online'}
            data-leaderboard-anchor aria-describedby={eligibility ? 'daily-play-eligibility' : undefined}
            onClick={() => { void start(); }}><Play size={18} aria-hidden="true" />{launching ? translate('Starting...') : translate('Play Daily {{mode}}', { mode: translateLabel(MODE_LABELS[mode]) })}
            <LeaderboardIndicator eligibility={eligibility} id="daily-play-eligibility" />
          </button>
          <button ref={leaderboardButton} type="button" className={styles.leaderboardButton}
            data-pad-initial={focusLeaderboard || undefined} disabled={launching || network.mode !== 'online'} onClick={() => onLeaderboard(mode)}>
            <ListOrdered size={18} aria-hidden="true" />{translate('Leaderboard')}</button>
          {error && <div className={styles.error} role="status"><span>{translateLabel(error)}</span>
            <button type="button" title={translate('Refresh daily challenge')} aria-label={translate('Refresh daily challenge')} onClick={() => setRefresh((value) => value + 1)}>
              <RefreshCw size={18} aria-hidden="true" />
            </button>
          </div>}
        </section>
      </div>
    </MenuScreen>
  );
}