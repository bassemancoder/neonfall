import { translate, translateLabel } from '@/i18n';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Globe, Lock, LogIn, Plus, Users } from 'lucide-react';
import { anonGuestTag, isAccountName, isRoomCode, MAX_ROOM_PLAYERS, normalizeRoomCode, ROOM_CODE_LENGTH, type RoomJoinRole, type RoomVisibility } from '@neonfall/core/net';
import { beginCodeEdit, editCode, type CodeEdit } from '@/input/roomCodeEditor';
import { gamepadInput } from '@/input/gamepad/GamepadInput';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { createRoom, pinnedShard } from '@/net/shards';
import { accountStore } from '@/net/account';
import { checkVersion, forceRefresh, type VersionCheck } from '@/net/version';
import styles from './RemoteSetupScreen.module.css';
import { ShardDebugPanel } from './ShardDebugPanel';
import { getRoomResume, subscribeRoomResume, type RoomResumeTicket } from '@/net/roomResume';
import { PublicRoomsScreen, PUBLIC_ROOM_FILTERS } from './PublicRoomsScreen';
import type { PublicRoomType } from '@/net/publicRooms';
import { TaggedName } from '../../account/gamerTagIdentity';
import { ShardWakeNotice } from '../../menu/ShardWakeNotice';

export interface RemoteSetupProps {
  /** The guest's saved gamer tag; a signed-in account's tag replaces it. */
  gamerTag: string;
  hosting?: boolean;
  initialVisibility?: RoomVisibility;
  /** A room code from an invite link. */
  invite?: string;
  joining: boolean;
  /** Reported by the session, e.g. an unknown room or an unreachable shard. */
  joinError: string | null;
  onJoin: (code: string, gamerTag: string, role?: RoomJoinRole) => void;
  onRejoin: (ticket: RoomResumeTicket) => void;
  onHost: () => void;
  /** Shown while this tab still belongs to a party. */
  onBackToParty?: () => void;
  onBack: () => void;
}

export function RemoteSetupScreen({
  gamerTag,
  hosting = false,
  initialVisibility = 'public',
  invite,
  joining,
  joinError,
  onJoin,
  onRejoin,
  onHost,
  onBackToParty,
  onBack,
}: RemoteSetupProps) {
  const { account, status: accountStatus } = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const recovery = useSyncExternalStore(subscribeRoomResume, getRoomResume);
  const [code, setCode] = useState(invite ?? '');
  const [visibility, setVisibility] = useState<RoomVisibility>(initialVisibility);
  const [filter, setFilter] = useState<PublicRoomType | 'all'>('all');
  const [capacity, setCapacity] = useState<number | 'all'>('all');
  const creation = useRef<AbortController | null>(null);
  const [editing, setEditing] = useState<CodeEdit | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const joinRef = useRef<HTMLButtonElement>(null);
  const openHostRef = useRef<HTMLButtonElement>(null);
  const rejoinRef = useRef<HTMLButtonElement>(null);
  const hostRef = useRef<HTMLButtonElement>(null);
  const visibilityRef = useRef<HTMLDivElement>(null);
  const focusJoin = useRef(false);
  const inviteFocused = useRef(false);
  const wasHosting = useRef(hosting);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState<VersionCheck>({ state: 'checking' });
  const [pinned] = useState(() => pinnedShard(window.location.search));

  useEffect(() => {
    return () => { creation.current?.abort(); };
  }, [hosting]);

  // Only online play cares: a stale page and a newer server can disagree about the wire.
  useEffect(() => {
    let cancelled = false;
    void checkVersion(__APP_VERSION__).then((result) => {
      if (!cancelled) setVersion(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const displayedName = account?.leaderboardName ?? gamerTag;
  const trimmedName = account ? displayedName : anonGuestTag(displayedName);
  const validName = account ? isAccountName(displayedName) : trimmedName !== '';
  const rejectedName = displayedName.trim() !== '' && !validName;
  const stale = version.state === 'stale';
  const readyToJoin =
    !busy && !joining && !stale && validName && isRoomCode(normalizeRoomCode(code));

  const menuRef = useMenuNavigation({
    id: hosting ? 'remote-host' : 'remote-setup',
    onBack,
    onAction: (action, element) => {
      if (editing) {
        if (action === 'accept' || action === 'back' || action === 'menu') {
          gamepadInput.reset();
          if (action === 'accept') {
            setCode(editing.value);
            focusJoin.current = true;
          }
          setEditing(null);
        } else if (action === 'up' || action === 'down' || action === 'left' || action === 'right') {
          setEditing(editCode(editing, action));
        }
        return true;
      }
      if (!hosting && action === 'down' && element === rejoinRef.current) {
        const target = menuRef.current?.querySelector<HTMLSelectElement>('[data-room-filter]');
        if (target) {
          document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
          target.dataset.padFocus = 'true';
          target.focus();
          target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return true;
        }
      }
      if (!hosting && action === 'down' && element?.closest('thead')) {
        const header = element.closest('thead')!;
        const bottom = element.getBoundingClientRect().bottom;
        if ([...header.querySelectorAll('button')].some((button) => button.getBoundingClientRect().top >= bottom)) return false;
        const target = header.closest('table')?.querySelector<HTMLButtonElement>('tbody button:not(:disabled)');
        if (target) {
          document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
          target.dataset.padFocus = 'true';
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          return true;
        }
      }
      if (action === 'accept' && element === codeRef.current) {
        gamepadInput.reset();
        setEditing(beginCodeEdit(code));
        return true;
      }
      return false;
    },
    onAdjust: (element, direction) => {
      if (element.hasAttribute('data-room-filter')) {
        const index = PUBLIC_ROOM_FILTERS.findIndex((option) => option.value === filter);
        setFilter(PUBLIC_ROOM_FILTERS[Math.max(0, Math.min(PUBLIC_ROOM_FILTERS.length - 1, index + direction))].value);
        return true;
      }
      if (element.hasAttribute('data-room-capacity')) {
        const values: Array<number | 'all'> = ['all', ...Array.from({ length: MAX_ROOM_PLAYERS - 1 }, (_, index) => index + 2)];
        setCapacity(values[Math.max(0, Math.min(values.length - 1, values.indexOf(capacity) + direction))]);
        return true;
      }
      return false;
    },
  });

  useLayoutEffect(() => {
    if (editing) codeRef.current?.setSelectionRange(editing.cursor, editing.cursor + 1);
    if (focusJoin.current && joinRef.current && !joinRef.current.disabled) {
      focusJoin.current = false;
      codeRef.current?.removeAttribute('data-pad-focus');
      joinRef.current.dataset.padFocus = 'true';
      joinRef.current.focus();
    }
  }, [editing, readyToJoin]);

  // Only on arrival: later focus jumps would interrupt someone typing their name.
  useLayoutEffect(() => {
    const join = joinRef.current;
    if (!invite || inviteFocused.current || hosting || !join || join.disabled) return;
    inviteFocused.current = true;
    if (document.body.dataset.gamepad === 'true') {
      document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
      join.dataset.padFocus = 'true';
    }
    join.focus({ preventScroll: true });
    join.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [invite, readyToJoin, hosting]);

  useLayoutEffect(() => {
    if (wasHosting.current && !hosting) openHostRef.current?.focus();
    wasHosting.current = hosting;
  }, [hosting]);

  const host = async () => {
    if (!validName || busy || joining || stale) return;
    const controller = new AbortController();
    creation.current = controller;
    setBusy(true);
    setError(null);
    try {
      const created = await createRoom({ visibility, signal: controller.signal, ...(pinned === null ? {} : { shard: pinned }) });
      if (!controller.signal.aborted) onJoin(created, trimmedName, 'player');
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not create a room.');
    } finally {
      setBusy(false);
      if (creation.current === controller) creation.current = null;
    }
  };

  return (
    <MenuScreen ref={menuRef} className={`${styles.screen} ${hosting ? '' : styles.browser}`} onBack={onBack}>
      <div className={styles.inner}>
        <header className={styles.heading}>
          <h1 className={styles.title}>{translate(hosting ? 'Host a room' : 'Online Play')}</h1>
          {!hosting && <button ref={openHostRef} type="button" className={`${styles.button} ${styles.hostEntry}`} disabled={joining || stale || !validName} onClick={onHost}>
            <Plus size={18} />{translate('Host a room')}</button>}
        </header>
        <p className={styles.identity} data-player-name>
          <TaggedName name={displayedName} {...(account ? {} : { identity: 'guest' as const })} />
        </p>
        {!account && <p className={styles.help} data-verify-hint>{translate('Sign in on the main menu to verify your gamer tag.')}</p>}
        {rejectedName && <p className={styles.error} role="alert">{translate('Please choose another gamer tag.')}</p>}
        <ShardWakeNotice className={styles.waking} />

        {(version.state === 'stale' || version.state === 'update') && (
          <section className={`${styles.stale} ${version.state === 'update' ? styles.update : ''}`}
            role={version.state === 'stale' ? 'alert' : 'status'} aria-live={version.state === 'stale' ? 'assertive' : 'polite'}>
            <span className={styles.staleTitle}>{translate(version.state === 'stale' ? 'This page is out of date' : 'A newer version is available')}</span>
            <span className={styles.help}>{translate(version.state === 'stale'
              ? 'The server is running a newer build, so online play is held back until this page catches up. Refreshing clears the cached copy.'
              : 'You can keep playing online. Refresh when convenient to get the latest version.')}</span>
            <span className={styles.staleVersions}>
              {version.state === 'stale'
                ? translate('this page {{client}} · server {{server}}', { client: version.client, server: version.server })
                : translate('this page {{client}} · latest {{latest}}', { client: version.client, latest: version.latest })}
            </span>
            <button type="button" className={styles.button} onClick={() => void forceRefresh()}>{translate('Force refresh')}</button>
          </section>
        )}

        {!hosting && recovery.ticket && <section className={styles.recovery}>
          <span className={styles.label}>{translate('Previous room: {{code}}', { code: recovery.ticket.code })}</span>
          <button ref={rejoinRef} type="button" className={`${styles.button} ${styles.rejoin}`}
            disabled={busy || joining || stale || !validName || accountStatus === 'restoring' ||
              (account?.sessionId ?? null) !== recovery.ticket.accountSessionId}
            onClick={() => { if (recovery.ticket) onRejoin(recovery.ticket); }}>{translate('Rejoin room')}</button>
          <p className={styles.help}>{(account?.sessionId ?? null) !== recovery.ticket.accountSessionId
            ? translate('The original guest or account session is required.')
            : translate('Recover your seat if this round is still available. The last human leaving closes the room.')}</p>
        </section>}

        {hosting && <section className={styles.group}>
          <span className={styles.label}>{translate('Room visibility')}</span>
          <div ref={visibilityRef} className={styles.visibility} role="group" aria-label={translate('Room visibility')}>
            <button type="button" data-pad-initial disabled={busy || joining} aria-pressed={visibility === 'public'} onClick={() => setVisibility('public')}><Globe size={16} />{translate('Public')}</button>
            <button type="button" disabled={busy || joining} aria-pressed={visibility === 'private'} onClick={() => setVisibility('private')}><Lock size={16} />{translate('Private')}</button>
          </div>
          <button
            ref={hostRef}
            type="button"
            className={styles.button}
            disabled={busy || joining || stale || !validName}
            onClick={() => void host()}
          >
            <Plus size={16} />{busy ? translate('Creating...') : joining ? translate('Joining...') : translate('Create room')}
          </button>
        </section>}

        {!hosting && onBackToParty && <button type="button" className={styles.button} onClick={onBackToParty} data-back-to-party>
          <Users size={16} />{translate('Back to party')}
        </button>}

        {!hosting && <PublicRoomsScreen gamerTag={trimmedName} joining={joining} disabled={stale || !validName}
          filter={filter} capacity={capacity} onFilter={setFilter} onCapacity={setCapacity} onJoin={onJoin} />}

        {!hosting && <section className={styles.joinSection}>
          <label className={styles.label} htmlFor="code">{translate('Join a room')}</label>
          {invite && <p className={styles.help} data-invite>{translate('You were invited to room {{code}}.', { code: invite })}</p>}
          <div className={styles.codeRow}>
          <input
            id="code"
            ref={codeRef}
            className={`${styles.input} ${styles.code}`}
            value={editing?.value ?? code}
            readOnly={editing !== null}
            maxLength={ROOM_CODE_LENGTH + 2}
            placeholder={translate('Room code')}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            onChange={(event) => { setEditing(null); setCode(event.target.value); }}
            onBlur={() => setEditing(null)}
            onKeyDown={(event) => {
              if (editing) {
                if (event.key === 'Escape') setEditing(null);
                return;
              }
              if (event.key === 'Enter' && readyToJoin) {
                onJoin(normalizeRoomCode(code), trimmedName);
              }
            }}
          />
          <button
            ref={joinRef}
            type="button"
            className={styles.button}
            disabled={!readyToJoin}
            onClick={() => onJoin(normalizeRoomCode(code), trimmedName)}
          ><LogIn size={16} />{translate('Join')}</button>
          </div>
        </section>}

        {(error ?? joinError ?? recovery.error) && <p className={styles.error} role="alert">{translateLabel(error ?? joinError ?? recovery.error ?? '')}</p>}

        {hosting && pinned !== null && <ShardDebugPanel pinned={pinned} />}
      </div>
    </MenuScreen>
  );
}
