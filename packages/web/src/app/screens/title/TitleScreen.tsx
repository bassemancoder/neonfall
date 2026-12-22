import { translate, translateLabel } from '@/i18n';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CalendarDays, LogIn } from 'lucide-react';
import type { NetworkPermission } from '@/net/connectivity';
import { GAME_MODE_IDS, type GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import { soloMatchConfig } from '@neonfall/core/game';
import { claimAutoRefresh, forceRefresh, versionTarget, watchVersion, type VersionCheck } from '@/net/version';
import { formatScore, formatTime, modeLabel, MODE_BLURBS } from '../../format';
import { loadBest, loadChillStats, loadHistory } from '../../persistence';
import { ChillDialog } from '../../chill/ChillMenu';
import type { ChillStats } from '../../chill/chillStats';
import { MenuScreen } from '../../menu/MenuScreen';
import { MenuHeader } from '../../menu/MenuHeader';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import type { MenuAction } from '@/input/gamepad/GamepadInput';
import { AccountControls } from '../../account/AccountControls';
import { randomGuestTag } from '../../account/guestTag';
import { displayGamerTag, TaggedName } from '../../account/gamerTagIdentity';
import { accountStore } from '@/net/account';
import { fullscreenState, fullscreenSupported, launchedAsApp, subscribeFullscreen, toggleFullscreen, type FullscreenState } from '../../platform/fullscreen';
import { enforcedFullscreen } from '../../platform/enforcedFullscreen';
import { LeaderboardIndicator, useLeaderboardIdentity } from '../../scores/LeaderboardIndicator';
import { leaderboardEligibility } from '../../scores/leaderboardEligibility';
import type { TitleView } from '../../navigation';
import type { Onboarding } from '../../account/onboarding';
import { OfflineTournamentEntry, TournamentEntry } from './TournamentEntry';
import { ShardWakeNotice } from '../../menu/ShardWakeNotice';
import styles from './TitleScreen.module.css';

const SOLO_MODE_IDS: readonly GameModeId[] = [...GAME_MODE_IDS.filter((mode) => mode !== 'chill'), 'chill'];

function bestLabel(mode: GameModeId, chillStats: ChillStats | null, blockGeometry: BlockGeometry): string | null {
  const best = mode === 'chill'
    ? blockGeometry === 'projected3d' ? chillStats?.geometryBests?.solo : chillStats?.bests.solo
    : loadBest(mode, blockGeometry);
  if (!best) return null;
  if (mode === 'sprint') {
    return best.lines >= 40 ? translate('Best {{value}}', { value: formatTime(best.elapsedTicks) }) : null;
  }
  return translate('Best {{value}}', { value: formatScore(best.score) });
}

/**
 * Recent form, averaged over the last few runs. A personal best moves rarely and says
 * nothing about whether today is going well; this is the number that answers that.
 */
function trendLabel(mode: GameModeId, chillStats: ChillStats | null, blockGeometry: BlockGeometry): string | null {
  const chillHistory = blockGeometry === 'projected3d'
    ? chillStats?.geometryHistory?.solo ?? []
    : chillStats?.history.solo ?? [];
  const recent = (mode === 'chill' ? chillHistory : loadHistory(mode, blockGeometry)).slice(0, 5);
  // One run on its own is already reported as the best, so there is nothing to add yet.
  if (recent.length < 2) return null;

  if (mode === 'sprint') {
    const finished = recent.filter((run) => run.lines >= 40);
    if (finished.length === 0) return null;
    const average = finished.reduce((sum, run) => sum + run.elapsedTicks, 0) / finished.length;
    return translate('Recent {{value}}', { value: formatTime(average) });
  }

  const average = recent.reduce((sum, run) => sum + run.score, 0) / recent.length;
  return translate('Recent {{value}}', { value: formatScore(Math.round(average)) });
}

export interface TitleScreenProps {
  view: TitleView;
  onOpen: (view: TitleView) => void;
  onBack: () => void;
  soloFocus?: GameModeId;
  network: NetworkPermission;
  /** The Go online dialog, open while an Offline player chooses how to go online. */
  onboarding: Onboarding | null;
  onSignIn: () => void;
  /** A room code from an invite link, waiting for the player to go online. */
  invite?: string;
  onChangeMode: (online: boolean, name?: string) => void;
  onCancelName: () => void;
  scoreStatus: string | null;
  /** A score is still uploading or being verified; reloading now could lose it. */
  scorePending?: boolean;
  blockGeometry: BlockGeometry;
  onBlockGeometryChange: (blockGeometry: BlockGeometry) => void;
  onStartSolo: (mode: GameModeId, blockGeometry: BlockGeometry, chillLevel?: number) => void;
  onLocalMultiplayer: () => void;
  onRemoteMultiplayer: () => void;
  /** Party Mode: creates a party, or returns to the one this tab is in (its code). */
  onParty?: () => Promise<void> | void;
  partyCode?: string | null;
  partyError?: string | null;
  onSettings: () => void;
  onHelp: () => void;
  onAbout: () => void;
  focusAbout?: boolean;
  onLeaderboard: () => void;
  focusLeaderboard?: boolean;
  onDailyChallenge: () => void;
  focusDaily?: boolean;
  onTournament?: () => void;
  focusTournament?: boolean;
  onProfile?: () => void;
  focusGamerTag?: boolean;
}

export function TitleScreen({
  view, onOpen, onBack,
  soloFocus,
  network, onboarding, onSignIn, invite, onChangeMode, onCancelName, scoreStatus, scorePending = false,
  blockGeometry, onBlockGeometryChange,
  onStartSolo,
  onLocalMultiplayer,
  onRemoteMultiplayer,
  onParty,
  partyCode = null,
  partyError = null,
  onSettings,
  onHelp,
  onAbout,
  focusAbout = false,
  onLeaderboard,
  focusLeaderboard = false,
  onDailyChallenge,
  focusDaily = false,
  onTournament,
  focusTournament = false,
  onProfile,
  focusGamerTag = false,
}: TitleScreenProps) {
  const [version, setVersion] = useState<VersionCheck>({ state: 'checking' });
  const [refreshing, setRefreshing] = useState(false);
  const { account, status: accountStatus } = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const leaderboardIdentity = useLeaderboardIdentity();
  const [enteringChill, setEnteringChill] = useState(false);
  const [creatingParty, setCreatingParty] = useState(false);
  const openParty = () => {
    if (!onParty || creatingParty) return;
    setCreatingParty(true);
    void Promise.resolve(onParty()).finally(() => setCreatingParty(false));
  };
  const chillButton = useRef<HTMLButtonElement>(null);
  const aboutButton = useRef<HTMLButtonElement>(null);
  const dailyButton = useRef<HTMLButtonElement>(null);
  const leaderboardButton = useRef<HTMLButtonElement>(null);
  const navRow = useRef<HTMLDivElement>(null);
  const identityRow = useRef<HTMLDivElement>(null);
  const modesRow = useRef<HTMLDivElement>(null);
  const menuRef = useMenuNavigation({ id: `title-${view}`, onBack: () => {
    if (accountStore.getSnapshot().status === 'signing-in') accountStore.cancel();
    else onBack();
  }, onAction: (action, element) => enterNavRow(navRow.current, action, element) ||
    enterIdentityRow(identityRow.current, modesRow.current, action, element) });

  useEffect(() => {
    if (!soloFocus) return;
    const target = menuRef.current?.querySelector<HTMLButtonElement>(`[data-solo-mode="${soloFocus}"]`);
    if (!target) return;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') target.dataset.padFocus = 'true';
    target.focus();
  }, [soloFocus, menuRef]);

  useEffect(() => {
    if (focusAbout && document.activeElement === document.body) aboutButton.current?.focus();
  }, [focusAbout]);

  useEffect(() => {
    if (focusDaily) dailyButton.current?.focus({ preventScroll: true });
  }, [focusDaily]);

  useEffect(() => {
    if (!focusTournament) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[data-tournament-entry]')?.focus({ preventScroll: true });
  }, [focusTournament, menuRef, network.mode]);

  useEffect(() => {
    if (!focusLeaderboard || !leaderboardButton.current) return;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') leaderboardButton.current.dataset.padFocus = 'true';
    leaderboardButton.current.focus();
  }, [focusLeaderboard]);

  useEffect(() => {
    if (!focusGamerTag) return;
    const target = menuRef.current?.querySelector<HTMLButtonElement>('[data-gamer-tag]');
    if (!target) return;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') target.dataset.padFocus = 'true';
    target.focus();
  }, [focusGamerTag, menuRef]);

  useEffect(() => {
    if (view !== 'root' || network.mode !== 'online') { setVersion({ state: 'offline' }); return; }
    return watchVersion(__APP_VERSION__, setVersion);
  }, [view, network.mode, network.signal]);

  // A newer build loads by itself, but never over a sign-in, the Go online dialog or a score still uploading.
  const busy = onboarding !== null || scorePending ||
    accountStatus === 'signing-in' || accountStatus === 'choosing-tag' || accountStatus === 'signing-out';
  useEffect(() => {
    if (view !== 'root' || refreshing || busy) return;
    const target = versionTarget(version);
    if (!target || !claimAutoRefresh(target)) return;
    setRefreshing(true);
    void forceRefresh();
  }, [view, version, busy, refreshing]);

  const chillStats = view === 'solo' ? loadChillStats() : null;
  const content = (
      <div className={styles.inner}>
        <MenuHeader title={view === 'solo' ? translate('Single Player') : view === 'multiplayer' ? translate('Multiplayer') : undefined}>
          {view === 'root' && <div className={styles.connectivity} role="group" aria-label={translate('Connection mode')}>
            <button type="button" aria-pressed={network.mode === 'offline'} onClick={() => onChangeMode(false)}>{translate('Offline')}</button>
            <button type="button" aria-pressed={network.mode === 'online'} onClick={() => onChangeMode(true)}>{translate('Online')}</button>
          </div>}
          {network.mode === 'online' && (view === 'root' ? (
            <div ref={identityRow} className={styles.identityRow}>
              {!account && network.name && <p className={styles.guestName} data-guest-name
                aria-label={displayGamerTag(network.name, 'guest')}>
                <TaggedName name={network.name} identity="guest" />
              </p>}
              <AccountControls {...(onProfile ? { onProfile } : {})} />
            </div>
          ) : (account || network.name) && <p className={styles.identity}>{account ? account.leaderboardName : <TaggedName name={network.name} identity="guest" />}</p>)}
        </MenuHeader>
        {scoreStatus && <p className={styles.scoreStatus} role="status">{scoreStatus}</p>}
        {!account && onboarding && <GoOnlineDialog
          savedTag={network.name}
          {...(invite ? { invite } : {})}
          {...(accountStore.serverUrl ? { onSignIn, error: onboarding.error } : {})}
          onConfirm={(name) => onChangeMode(true, name)}
          onCancel={onCancelName}
        />}

        {view === 'root' && (
          <div ref={modesRow} className={styles.modes}>
            <button ref={dailyButton} type="button" className={styles.mode} disabled={network.mode !== 'online'} onClick={onDailyChallenge}>
              <span className={styles.modeName}><CalendarDays size={18} aria-hidden="true" />{' '}{translate('Daily Challenge')}</span>
            </button>
            <button type="button" data-pad-initial className={styles.mode} onClick={() => onOpen('solo')}>
              <span className={styles.modeName}>{translate('Single Player')}</span>
              <span className={styles.modeBlurb}>{translate('Classic modes, Practice and Architect.')}</span>
            </button>
            <button type="button" className={styles.mode} onClick={() => onOpen('multiplayer')}>
              <span className={styles.modeName}>{translate('Multiplayer')}</span>
              <span className={styles.modeBlurb}>{translate('Versus or co-op with up to six players.')}</span>
            </button>
            {onTournament && (network.mode === 'online'
              ? <TournamentEntry onOpen={onTournament} signal={network.signal} />
              : <OfflineTournamentEntry />)}
          </div>
        )}

        {view === 'solo' && (
          <>
          <div className={styles.blocks}>
            <span>{translate('Blocks')}</span>
            <div className={styles.connectivity} role="group" aria-label={translate('Blocks')}>
              <button type="button" aria-pressed={blockGeometry === 'planar'} onClick={() => onBlockGeometryChange('planar')}>
                {translate('2D')}
              </button>
              <button type="button" aria-pressed={blockGeometry === 'projected3d'} onClick={() => onBlockGeometryChange('projected3d')}>
                {translate('Projected 3D')}
              </button>
            </div>
          </div>
          <div className={styles.modes}>
            {SOLO_MODE_IDS.map((mode) => {
              const best = bestLabel(mode, chillStats, blockGeometry);
              const trend = trendLabel(mode, chillStats, blockGeometry);
              const eligibility = leaderboardEligibility(soloMatchConfig({
                gameMode: mode, seed: 1,
                ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
              }), leaderboardIdentity);
              return (
                <button
                  key={mode}
                  ref={mode === 'chill' ? chillButton : undefined}
                  type="button"
                  data-pad-initial={mode === 'marathon' || undefined}
                  data-solo-mode={mode}
                  className={styles.mode}
                  data-leaderboard-anchor
                  aria-describedby={`solo-${mode}-eligibility`}
                  onClick={() => mode === 'chill' ? setEnteringChill(true) : onStartSolo(mode, blockGeometry)}
                >
                  <span className={styles.modeName}>{modeLabel(mode, true)}
                    <LeaderboardIndicator eligibility={eligibility} id={`solo-${mode}-eligibility`} />
                  </span>
                  <span className={styles.modeBlurb}>{translateLabel(MODE_BLURBS[mode])}</span>
                  {best && <span className={styles.modeBest}>{best}</span>}
                  {trend && <span className={styles.modeTrend}>{trend}</span>}
                </button>
              );
            })}
          </div>
          </>
        )}

        {enteringChill && <ChillDialog blockGeometry={blockGeometry}
          onStart={(level) => onStartSolo('chill', blockGeometry, level)} onClose={() => {
          setEnteringChill(false);
          chillButton.current?.focus();
        }} />}

        {view === 'multiplayer' && (
          <div className={styles.modes}>
            <button type="button" data-pad-initial className={styles.mode} onClick={onLocalMultiplayer}>
              <span className={styles.modeName}>{translate('Local')}</span>
              <span className={styles.modeBlurb}>{translate('Everyone plays on this device: versus, co-op or Tactics.')}</span>
            </button>
            <button type="button" className={styles.mode} disabled={network.mode !== 'online'} onClick={onRemoteMultiplayer}>
              <span className={styles.modeName}>{translate('Online')}</span>
              <span className={styles.modeBlurb}>{translate('Share a room code and play from anywhere.')}</span>
            </button>
            {onParty && <button type="button" className={styles.mode} disabled={network.mode !== 'online' || creatingParty}
              onClick={openParty} data-party-entry>
              <span className={styles.modeName}>{translate(partyCode ? 'Back to party' : 'Party')}</span>
              <span className={styles.modeBlurb}>{partyCode
                ? translate('Party {{code}} is still open.', { code: partyCode })
                : translate('Up to 50 people play events together: manual games, brackets or round robins.')}</span>
            </button>}
            {partyError && network.mode === 'online' && <p className={styles.signInError} role="alert" data-party-error>{translateLabel(partyError)}</p>}
          </div>
        )}

        {view === 'root' && (
          <div ref={navRow} className={styles.nav}>
            <button type="button" className={styles.settingsButton} onClick={onHelp}>{translate('How to play')}</button>
            <button ref={leaderboardButton} type="button" className={styles.settingsButton} disabled={network.mode !== 'online'} onClick={onLeaderboard}>{translate('Leaderboard')}</button>
            <button type="button" className={styles.settingsButton} onClick={onSettings}>{translate('Settings')}</button>
          </div>
        )}

        {view === 'root' && refreshing && (
          <p className={styles.update} role="status" data-auto-refresh>{translate('Updating to the latest version…')}</p>
        )}

        {view === 'root' && !refreshing && network.mode === 'online' && <ShardWakeNotice />}

        {view === 'root' && !refreshing && (version.state === 'update' || version.state === 'stale') && (
          <p className={styles.update} role="status">
            {translate(version.state === 'stale' ? 'This page is out of date' : 'A newer version is available')}
            <button type="button" className={styles.creditsButton} data-refresh-page onClick={() => void forceRefresh()}>{translate('Refresh')}</button>
          </p>
        )}

        {view === 'root' && (
          <div className={styles.footer}>
            <button ref={aboutButton} type="button" className={styles.creditsButton} data-about-entry onClick={onAbout}>{translate('About')}</button>
            {fullscreenSupported() && !launchedAsApp() && !enforcedFullscreen() && <FullscreenButton />}
          </div>
        )}
      </div>
  );
  return view === 'root'
    ? <div ref={menuRef} className={styles.screen}>{content}</div>
    : <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack}>{content}</MenuScreen>;
}

/**
 * Vertical controller moves into the nav row from the rows beside it. Offline, the disabled centre
 * entry leaves a gap that nearest-neighbour scoring would otherwise jump straight across, and the
 * disabled Tournament entry makes Multiplayer the last enabled entry above the row.
 */
function enterNavRow(nav: HTMLElement | null, action: MenuAction, element: HTMLElement | null): boolean {
  if (!nav || !element) return false;
  const lastAbove = [...nav.previousElementSibling?.querySelectorAll(':scope > button:not(:disabled)') ?? []].at(-1);
  const above = action === 'down' && lastAbove === element;
  const below = action === 'up' && nav.nextElementSibling?.contains(element) === true;
  if (!above && !below) return false;
  const center = (box: DOMRect) => box.left + box.width / 2;
  const from = center(element.getBoundingClientRect());
  // Sub-pixel differences must not break a tie, so equally near entries keep reading order.
  const target = [...nav.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    .reduce<HTMLButtonElement | null>((best, button) => !best ||
      Math.abs(center(button.getBoundingClientRect()) - from) < Math.abs(center(best.getBoundingClientRect()) - from) - 1 ? button : best, null);
  if (!target) return false;
  element.removeAttribute('data-pad-focus');
  target.dataset.padFocus = 'true';
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return true;
}

/**
 * Up from the first mode entry reaches the identity row's account action (Sign in or Sign out). Scoring
 * alone prefers the centred connection pill above it, skipping the row the player sees next.
 */
function enterIdentityRow(row: HTMLElement | null, modes: HTMLElement | null, action: MenuAction, element: HTMLElement | null): boolean {
  if (action !== 'up' || !row || !element || modes?.querySelector(':scope > button:not(:disabled)') !== element) return false;
  const target = [...row.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].at(-1);
  if (!target) return false;
  element.removeAttribute('data-pad-focus');
  target.dataset.padFocus = 'true';
  target.focus({ preventScroll: true });
  return true;
}

function FullscreenButton() {
  const state = useSyncExternalStore(subscribeFullscreen, fullscreenState, (): FullscreenState => 'none');
  const [refused, setRefused] = useState(false);
  // Any real transition answers the refusal, so a stale explanation cannot outlive it. A refused
  // request leaves the state untouched, so this never clears the message it just produced.
  useEffect(() => setRefused(false), [state]);
  // F11 fullscreen is real, so the label must admit it, but only the browser itself can leave it.
  const chrome = state === 'browser';
  return (
    <>
      <button
        id="fullscreen-toggle"
        type="button"
        className={styles.creditsButton}
        disabled={chrome}
        {...(chrome ? { title: translate('Use your browser shortcut to exit fullscreen.') } : {})}
        onClick={() => void toggleFullscreen().then((done) => setRefused(!done))}
      >
        {state === 'none' ? translate('Fullscreen') : translate('Exit fullscreen')}
      </button>
      {refused && <p className={styles.fullscreenRefused} role="status">
        {translate('Your browser blocked fullscreen. Use a key, click or tap instead.')}
      </p>}
    </>
  );
}

/**
 * How an Offline player goes online: Google sign-in first, so a new player names themselves once,
 * on their account, or as a guest under a generated tag they cannot edit.
 */
function GoOnlineDialog({ savedTag, invite, onSignIn, error = null, onConfirm, onCancel }: {
  savedTag: string; invite?: string;
  onSignIn?: () => void; error?: string | null;
  onConfirm: (name: string) => void; onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  // A valid saved tag stays; otherwise the guest is dealt an anonymous one.
  const [tag] = useState(() => savedTag || randomGuestTag());
  const menu = useMenuNavigation({ id: 'online-name', priority: 20, onBack: onCancel });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    first.current?.focus();
    return () => element?.close();
  }, []);
  const shown = displayGamerTag(tag, 'guest');
  return (
    <dialog ref={dialog} className={styles.nameDialog} aria-labelledby="online-name-title" aria-describedby="online-name-help"
      data-go-online onCancel={(event) => { event.preventDefault(); onCancel(); }}>
      <div ref={menu}><form onSubmit={(event) => { event.preventDefault(); onConfirm(tag); }}>
        <h2 id="online-name-title">{translate('Go online')}</h2>
        {invite && <p data-invite>{translate('Go online to join room {{code}}.', { code: invite })}</p>}
        {onSignIn && <div className={styles.signInChoice}>
          <p>{translate('Sign in to keep one verified gamer tag and rank on the leaderboards.')}</p>
          <button ref={first} type="button" className={styles.signInButton} data-pad-initial data-online-sign-in onClick={onSignIn}>
            <LogIn size={16} aria-hidden="true" /> {translate('Sign in with Google')}
          </button>
          {error && <p className={styles.signInError} role="alert">{translateLabel(error)}</p>}
          <p className={styles.orGuest}>{translate('Or play as a guest')}</p>
        </div>}
        <p>{translate('Your guest gamer tag')}</p>
        <p className={styles.guestPreview} data-guest-preview aria-label={shown}><TaggedName name={tag} identity="guest" /></p>
        <p id="online-name-help">{translate('As a guest, others see your gamer tag with ~ until you sign in to verify it.')}</p>
        <div className={styles.dialogActions}>
          <button type="button" onClick={onCancel}>{translate('Cancel')}</button>
          <button ref={onSignIn ? undefined : first} type="submit" data-pad-initial={onSignIn ? undefined : true}>{translate('Continue')}</button>
        </div>
      </form></div>
    </dialog>
  );
}
