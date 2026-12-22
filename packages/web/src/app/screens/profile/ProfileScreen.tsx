import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Activity, Award, CalendarCheck, CalendarDays, CalendarRange, Check, ChevronDown, ChevronsUp, Crown, Flame, FlameKindling, Gauge, Gem, Layers, Link, LockKeyhole, Medal, Mountain, MountainSnow, Orbit, RefreshCw, Repeat2, Rocket, Rows3, Shapes, Sparkles, Swords, Tornado, TrendingUp, Trophy, Waves, Zap, type LucideIcon } from 'lucide-react';
import {
  ACHIEVEMENT_IDS, DAILY_CLEAR_STREAK_TARGETS, DAILY_LINES_TARGETS, DAILY_RUNS_TARGETS, DAILY_SPEED_MIN_TICKS, DAILY_SPEED_TARGETS, DAILY_TSPIN_CHAIN_TARGETS,
  DAILY_TSPIN_ID, dailyClearStreakId, dailyLinesId, dailyRunsId, dailyTSpinChainId, MAX_DAILY_STREAK, profileDailyLines, profileStreakLength, type AchievementId,
  type ProfileView as ProfileData,
} from '@neonfall/core/net/profile';
import { DAILY_MODES, dailyWindow } from '@neonfall/core/net/dailyChallenge';
import { accountStore, type AccountIdentity } from '@/net/account';
import { fetchProfile } from '@/net/profile';
import { getLanguage, translate } from '@/i18n';
import { MenuHeader } from '../../menu/MenuHeader';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import styles from './ProfileScreen.module.css';
import { achievementPattern, PATTERN_COLUMNS, PATTERN_ROWS } from './achievementPattern';

// Lucide keeps renamed icons as aliases (Layers3 is Layers), so tests compare the drawn glyphs.
const LINES_ICONS = [Rows3, Layers, Mountain, MountainSnow];
const RUNS_ICONS = [CalendarDays, CalendarRange, Award, Trophy];
const PACE_ICONS = [Gauge, Zap, Rocket];
const CLEARS_ICONS = [Activity, TrendingUp, ChevronsUp];
const STREAK_ICONS = [Flame, FlameKindling, Sparkles, Gem];
const CLEAR_STREAK_ICONS = [Link, Waves];
const TSPIN_CHAIN_ICONS = [Repeat2, Orbit];
const PACE_TARGETS = DAILY_SPEED_TARGETS.filter((target) => target.stat === 'piecesPlaced');
const CLEARS_TARGETS = DAILY_SPEED_TARGETS.filter((target) => target.stat !== 'piecesPlaced');
const STREAK_IDS = ACHIEVEMENT_IDS.filter((id) => id.startsWith('daily_streak_'));

function tiered(icons: LucideIcon[], index: number, count: number) {
  return { Icon: icons[Math.min(index, icons.length - 1)], tier: { level: index + 1, count } };
}

export function achievementBadge(id: AchievementId): { name: string; hint: string; Icon: LucideIcon; tier?: { level: number; count: number } } {
  const lines = DAILY_LINES_TARGETS.findIndex((target) => dailyLinesId(target) === id);
  if (lines >= 0) {
    const count = new Intl.NumberFormat(getLanguage()).format(DAILY_LINES_TARGETS[lines]);
    return { name: translate('Daily Lines {{count}}', { count }), hint: translate('Clear {{count}} lines in one day.', { count }),
      ...tiered(LINES_ICONS, lines, DAILY_LINES_TARGETS.length) };
  }
  const runs = DAILY_RUNS_TARGETS.findIndex((target) => dailyRunsId(target) === id);
  if (runs >= 0) {
    const count = new Intl.NumberFormat(getLanguage()).format(DAILY_RUNS_TARGETS[runs]);
    return { name: translate('Daily Runs {{count}}', { count }), hint: translate('Finish {{count}} Daily challenges in total.', { count }),
      ...tiered(RUNS_ICONS, runs, DAILY_RUNS_TARGETS.length) };
  }
  const speed = DAILY_SPEED_TARGETS.find((target) => target.id === id);
  if (speed) {
    const rate = new Intl.NumberFormat(getLanguage()).format(speed.perSecond);
    return speed.stat === 'piecesPlaced'
      ? { name: translate('Daily Pace: {{rate}} pieces/sec', { rate }), hint: translate('Average {{rate}} pieces/sec in a Daily run.', { rate }),
        ...tiered(PACE_ICONS, PACE_TARGETS.indexOf(speed), PACE_TARGETS.length) }
      : { name: translate('Daily Clears: {{rate}} lines/sec', { rate }), hint: translate('Average {{rate}} lines/sec in a Daily run.', { rate }),
        ...tiered(CLEARS_ICONS, CLEARS_TARGETS.indexOf(speed), CLEARS_TARGETS.length) };
  }
  const clearStreak = DAILY_CLEAR_STREAK_TARGETS.findIndex((target) => dailyClearStreakId(target) === id);
  if (clearStreak >= 0) {
    const count = DAILY_CLEAR_STREAK_TARGETS[clearStreak];
    return { name: translate('Clear Streak {{count}}', { count }),
      hint: translate('Clear {{count}} lines in a row in a Daily run, without a piece that clears nothing.', { count }),
      ...tiered(CLEAR_STREAK_ICONS, clearStreak, DAILY_CLEAR_STREAK_TARGETS.length) };
  }
  const tSpinChain = DAILY_TSPIN_CHAIN_TARGETS.findIndex((target) => dailyTSpinChainId(target) === id);
  if (tSpinChain >= 0) {
    const count = DAILY_TSPIN_CHAIN_TARGETS[tSpinChain];
    return { name: translate('T-Spin Chain {{count}}', { count }),
      hint: translate('Clear lines with a full T-spin {{count}} times in a row in a Daily run, with no other line clear in between.', { count }),
      ...tiered(TSPIN_CHAIN_ICONS, tSpinChain, DAILY_TSPIN_CHAIN_TARGETS.length) };
  }
  if (id === DAILY_TSPIN_ID) {
    return { name: translate('T-Spin Clear'), hint: translate('Clear lines with a full T-spin in a Daily run.'), Icon: Tornado };
  }
  switch (id) {
    case 'daily_first': return { name: translate('Daily Debut'), hint: translate('Finish any Daily challenge.'), Icon: CalendarCheck };
    case 'daily_both_modes': return { name: translate('Daily All-Rounder'), hint: translate('Finish all three Daily modes.'), Icon: Shapes };
    case 'tournament_first_match': return { name: translate('Tournament Debut'), hint: translate('Finish a tournament match.'), Icon: Medal };
    case 'tournament_first_win': return { name: translate('First Tournament Win'), hint: translate('Win a tournament match.'), Icon: Swords };
    case 'tournament_champion': return { name: translate('Tournament Champion'), hint: translate('Win a tournament.'), Icon: Crown };
    default: {
      const days = Number(id.slice('daily_streak_'.length));
      return { name: translate('{{days}}-Day Streak', { days }), hint: translate('Play the Daily {{days}} days in a row.', { days }),
        ...tiered(STREAK_ICONS, STREAK_IDS.indexOf(id), STREAK_IDS.length) };
    }
  }
}

type AchievementState = 'earned' | 'progress' | 'unachieved';
const STATE_CLASS: Record<AchievementState, string | undefined> = { earned: styles.earned, progress: styles.inProgress, unachieved: styles.unachieved };
/** Each badge's background blocks, built once from its id. */
const PATTERNS = new Map(ACHIEVEMENT_IDS.map((id) => [id, achievementPattern(id)]));

function AchievementPattern({ id }: { id: AchievementId }) {
  return <svg className={styles.pattern} viewBox={`0 0 ${PATTERN_COLUMNS} ${PATTERN_ROWS}`} preserveAspectRatio="xMidYMid slice"
    aria-hidden="true" data-achievement-pattern>
    {PATTERNS.get(id)!.map(({ x, y, color }) => <rect key={`${x},${y}`} x={x + 0.06} y={y + 0.06} width={0.88} height={0.88} rx={0.14} fill={color} />)}
  </svg>;
}

export function formatPlayTime(ticks: number): string {
  const minutes = Math.floor(ticks / 3_600);
  if (minutes < 1) return translate('{{seconds}} s', { seconds: Math.floor(ticks / 60) });
  if (minutes < 60) return translate('{{minutes}} min', { minutes });
  return translate('{{hours}} h {{minutes}} min', { hours: new Intl.NumberFormat(getLanguage()).format(Math.floor(minutes / 60)), minutes: minutes % 60 });
}

// Each number keeps its unit on the same line; text content stays exactly the translated string.
function PlayTime({ text }: { text: string }) {
  const parts = [...text.matchAll(/(\d(?:[\d.,\u00a0\u202f]*\d)?)(\D*?)(\s*)(?=\d|$)/g)];
  return <>{parts.map(([, number, unit, gap], index) => <span key={index}>
    <span className={styles.timePart} data-play-time-part>{number}<small>{unit}</small></span>{gap}
  </span>)}</>;
}

function AchievementGroup({ state, label, count, initiallyOpen, children }: {
  state: AchievementState; label: string; count: number; initiallyOpen: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const id = useId();
  return <section className={styles.section}>
    <h3><button type="button" id={`${id}-toggle`} className={styles.disclosure} data-achievement-group-toggle={state}
      {...(state === 'unachieved' ? { 'data-unachieved-toggle': true } : {})}
      aria-expanded={open} aria-controls={id} onClick={() => setOpen((shown) => !shown)}>
      <ChevronDown size={18} aria-hidden="true" />
      <span>{label}</span>
      <span className={styles.count}>{new Intl.NumberFormat(getLanguage()).format(count)}</span>
    </button></h3>
    <div id={id} role="region" aria-labelledby={`${id}-toggle`} hidden={!open} tabIndex={0} data-pad-scroll
      data-achievement-group={state}>
      {children}
    </div>
  </section>;
}

export function ProfileView({ profile, now }: { profile: ProfileData; now: number }) {
  const grants = new Map(profile.unlocks.map((grant) => [grant.id, grant]));
  const streak = profileStreakLength(profile.dailyStreak, now);
  const days = new Intl.NumberFormat(getLanguage()).format(streak) + (streak === MAX_DAILY_STREAK ? '+' : '');
  const linesToday = profileDailyLines(profile, now);
  const format = (value: number) => new Intl.NumberFormat(getLanguage()).format(value);
  const achievements = ACHIEVEMENT_IDS.map((id) => {
    const grant = grants.get(id);
    const lines = DAILY_LINES_TARGETS.find((target) => dailyLinesId(target) === id);
    const runs = DAILY_RUNS_TARGETS.find((target) => dailyRunsId(target) === id);
    const target = lines ?? runs ?? (id.startsWith('daily_streak_') ? Number(id.slice('daily_streak_'.length)) : id === 'daily_both_modes' ? DAILY_MODES.length : null);
    const progress = target === null ? 0 : lines !== undefined ? linesToday : runs !== undefined ? profile.dailyRuns ?? 0
      : id === 'daily_both_modes' ? profile.dailyModes.length : streak;
    const state: AchievementState = grant ? 'earned' : progress > 0 ? 'progress' : 'unachieved';
    return { id, ...achievementBadge(id), grant, target, progress, state };
  });
  const earned = achievements.filter((entry) => entry.state === 'earned');
  const inProgress = achievements.filter((entry) => entry.state === 'progress');
  const unachieved = achievements.filter((entry) => entry.state === 'unachieved');
  const list = (entries: typeof achievements) => <ul className={styles.list}>
    {entries.map(({ id, name, hint, Icon, tier, grant, target, progress, state }) =>
      <li key={id} className={`${styles.achievement} ${STATE_CLASS[state]}`} data-achievement={id} data-unlocked={Boolean(grant)} data-achievement-state={state}>
        <AchievementPattern id={id} />
        <div className={styles.emblem} aria-hidden="true">
          <span className={styles.hex}><span className={styles.hexInner}><Icon size={40} strokeWidth={1.8} /></span></span>
          {state === 'unachieved' && <span className={styles.lock}><LockKeyhole size={15} strokeWidth={2.2} /></span>}
        </div>
        {tier && <div className={styles.tier} aria-hidden="true">
          {Array.from({ length: tier.count }, (_, pip) => <span key={pip} className={pip < tier.level ? styles.pipOn : undefined} />)}
        </div>}
        <h4>{name}</h4>
        <p>{hint}</p>
        <div className={styles.footer} data-achievement-footer>
          {!grant && target !== null && <div className={styles.progress}>
            <progress aria-label={name} value={Math.min(progress, target)} max={target} />
            <span>{format(Math.min(progress, target))} / {format(target)}</span>
          </div>}
          {grant ? <span className={styles.status}><Check size={14} aria-hidden="true" />
            {translate('Unlocked {{date}}', { date: new Intl.DateTimeFormat(getLanguage(), { dateStyle: 'medium' }).format(grant.unlockedAt) })}
          </span> : <span className={styles.status}><LockKeyhole size={14} aria-hidden="true" />{translate('Not unlocked')}</span>}
        </div>
      </li>)}
  </ul>;
  const totals = profile.totals ?? { games: 0, lines: 0, pieces: 0, ticks: 0 };
  const stats = [
    { id: 'games', label: translate('Games played'), value: format(totals.games) },
    { id: 'lines', label: translate('Lines cleared'), value: format(totals.lines) },
    { id: 'pieces', label: translate('Pieces placed'), value: format(totals.pieces) },
    { id: 'time', label: translate('Play time'), value: <PlayTime text={formatPlayTime(totals.ticks)} /> },
  ];
  return <>
    <div className={styles.summary}>
      <h3 className={styles.gamerTag} data-profile-name>{profile.gamerTag}</h3>
      <p>{translate('{{earned}} / {{total}} achievements', { earned: earned.length, total: ACHIEVEMENT_IDS.length })}</p>
      <p data-profile-streak>{translate('Daily streak: {{days}}', { days })}</p>
    </div>
    <section className={styles.section} data-profile-stats>
      <h3 tabIndex={0} data-pad-scroll>{translate('Stats')}</h3>
      <dl className={styles.stats}>
        {stats.map(({ id, label, value }) => <div key={id} className={styles.stat} data-profile-stat={id}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>)}
      </dl>
      <p className={styles.statsNote}>{translate('Totals from your ranked games, Daily runs, ranked online rounds and tournament matches, counting only your own lines and pieces.')}</p>
    </section>
    {earned.length > 0 && <AchievementGroup state="earned" label={translate('Unlocked')} count={earned.length} initiallyOpen>
      {list(earned)}
    </AchievementGroup>}
    {inProgress.length > 0 && <AchievementGroup state="progress" label={translate('In Progress')} count={inProgress.length} initiallyOpen>
      {list(inProgress)}
    </AchievementGroup>}
    {unachieved.length > 0 && <AchievementGroup state="unachieved" label={translate('Locked')} count={unachieved.length} initiallyOpen={false}>
      {list(unachieved)}
    </AchievementGroup>}
    <p className={styles.note}>{translate('Daily dates and line counts reset at 05:00 UTC, and one Daily a day counts toward a streak. Every finished Daily run counts toward Daily Runs, on any day. Speed goals need a Daily run of at least {{seconds}} active seconds. Daily lines count only your own clears in ranked games, Daily runs, ranked online rounds and tournaments. Tournament byes and forfeits do not count, except a final won by forfeit. Earned achievements stay unlocked.', { seconds: DAILY_SPEED_MIN_TICKS / 60 })}</p>
  </>;
}

export function ProfileScreen({ onBack }: { onBack: () => void }) {
  const { account } = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ account: AccountIdentity; value: ProfileData | null; receivedAt: number } | null>(null);
  const [now, setNow] = useState(0);
  const menuRef = useMenuNavigation({ id: 'profile', onBack, restoreFocus: false });
  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[data-pad-initial]')?.focus({ preventScroll: true });
  }, [menuRef]);
  useEffect(() => {
    setResult(null);
    if (!account) return;
    const controller = new AbortController();
    void fetchProfile(account, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted && !account.signal.aborted) setResult({ account, value, receivedAt: performance.now() });
    });
    return () => controller.abort();
  }, [account, refresh]);
  const value = result?.account === account ? result.value : null;
  useEffect(() => {
    if (!result?.value) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      const serverNow = result.value!.serverNow + performance.now() - result.receivedAt;
      setNow(serverNow);
      timer = setTimeout(update, dailyWindow(serverNow).endsAt - serverNow + 1);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
  }, [result]);
  const loading = Boolean(account && result?.account !== account);
  return <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onBack(); } }}>
    <div className={styles.inner}>
      <MenuHeader title={translate('Profile')} />
      <div className={styles.toolbar}>
        <h3 tabIndex={0} data-pad-scroll data-pad-initial>{translate('Achievements')}</h3>
        <button type="button" onClick={() => {
          const heading = menuRef.current?.querySelector<HTMLElement>('[data-pad-initial]');
          document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
          if (heading && document.body.dataset.gamepad === 'true') heading.dataset.padFocus = 'true';
          heading?.focus();
          setRefresh((count) => count + 1);
        }} disabled={!account || loading}
          title={translate('Refresh profile')} aria-label={translate('Refresh profile')}><RefreshCw size={18} aria-hidden="true" /></button>
      </div>
      {!account ? <p role="status">{translate('Sign in to view your profile.')}</p>
        : loading ? <p role="status">{translate('Loading profile...')}</p>
          : !value ? <p role="status">{translate('Profile unavailable.')}</p>
            : <ProfileView profile={value} now={now || value.serverNow} />}
    </div>
  </MenuScreen>;
}