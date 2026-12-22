import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { anonGuestTag, dailyMatchRequest, isAccountName, type RoomJoinRole } from '@neonfall/core/net';
import { getConnectivity, setConnectivity, subscribeConnectivity } from '@/net/connectivity';
import { accountStore } from '@/net/account';
import { startGamepadInput } from '@/input/gamepad/GamepadInput';
import { installSystemBack } from './platform/systemBack';
import { takeLaunchInvite } from './platform/inviteLink';
import { enforcedFullscreen, installEnforcedFullscreen } from './platform/enforcedFullscreen';
import { installOrientation } from './platform/orientation';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import type { LocalMatchRequest } from '@neonfall/core/game';
import { AboutScreen, type AboutFocus } from './screens/about/AboutScreen';
import { CreditsScreen } from './screens/about/CreditsScreen';
import { GameScreen } from './screens/local/GameScreen';
import { DailyChallengeScreen } from './screens/daily/DailyChallengeScreen';
import { ReplayScreen } from './screens/replay/ReplayScreen';
import { HelpScreen } from './screens/help/HelpScreen';
import { LeaderboardScreen } from './screens/leaderboard/LeaderboardScreen';
import { LegalScreen } from './screens/about/LegalScreen';
import { PrivacyScreen } from './screens/about/PrivacyScreen';
import { ServerStatusScreen } from './screens/status/ServerStatusScreen';
import { LicenseNoticesScreen } from './screens/about/LicenseNoticesScreen';
import { LobbyScreen } from './screens/online/LobbyScreen';
import { LocalSetupScreen } from './screens/local/LocalSetupScreen';
import { RemoteGameScreen } from './screens/online/RemoteGameScreen';
import { RemoteSetupScreen } from './screens/online/RemoteSetupScreen';
import { SettingsScreen } from './screens/settings/SettingsScreen';
import { TitleScreen } from './screens/title/TitleScreen';
import { ProfileScreen } from './screens/profile/ProfileScreen';
import { TacticsGameScreen } from './screens/tactics/TacticsGameScreen';
import { TournamentScreen } from './screens/tournament/TournamentScreen';
import { TournamentReplayScreen } from './screens/tournament/TournamentReplayScreen';
import { PartyScreen } from './screens/party/PartyScreen';
import { usePartySession, type PartySession } from './party/usePartySession';
import { livePartyGames, myPartyGame, partyRoomProgress } from './party/partyView';
import { RemoteTacticsScreen } from './screens/tactics/RemoteTacticsScreen';
import { loadLanguage, loadNetworkPreference, saveNetworkPreference } from './persistence';
import { setLanguage, useLanguage } from '@/i18n';
import { scoreStatusText, useScoreSubmission } from './scores/useScoreSubmission';
import { useRemoteRoom } from './screens/online/useRemoteRoom';
import type { RoomResumeTicket } from '@/net/roomResume';
import { HOME, SCREEN_STACK, titleHint, useNavigation, type NavigationActions, type Screen } from './navigation';
import { BackdropCanvas } from './menu/BackdropCanvas';
import { roomTagIdentities, TagIdentityProvider } from './account/gamerTagIdentity';
import { onboardingStep, type Onboarding } from './account/onboarding';
import backdropStyles from './menu/MenuBackdrop.module.css';

const BACKEND_SCREENS: readonly Screen['name'][] = ['remoteSetup', 'remoteHost', 'publicRooms', 'lobby', 'leaderboard', 'daily', 'serverStatus', 'tournament', 'profile', 'party'];
/** Screens that draw a match, which already paints this scenery behind its wells. */
const MATCH_SCREENS: readonly Screen['name'][] = ['game', 'dailyGame', 'tactics', 'leaderboardReplay', 'tournamentReplay'];

function soloRequest(gameMode: GameModeId, chillLevel = 1, blockGeometry: BlockGeometry = 'planar'): LocalMatchRequest {
  return {
    gameMode, seed: 0, matchMode: 'solo', playerCount: 1,
    ...(gameMode === 'chill' ? { chillLevel } : {}),
    ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
  };
}

export function App() {
  const language = useLanguage();
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  useEffect(startGamepadInput, []);
  useEffect(() => installSystemBack(), []);
  useEffect(() => (enforcedFullscreen() ? installEnforcedFullscreen() : undefined), []);
  useEffect(() => installOrientation(), []);
  const nav = useNavigation(HOME, SCREEN_STACK);
  const { screen, push, back, backTo, home } = nav;
  // Online without a guest tag is only for a saved account session, which then restores itself.
  const [initial] = useState(() => {
    const preference = loadNetworkPreference();
    setConnectivity(preference.mode, preference.name, accountStore.canRestore());
    return preference;
  });
  const network = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const account = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const [guestTag, setGuestTag] = useState(initial.name);
  // Runs before installSystemBack's effect, so its guard entry already has the clean URL.
  const [invite, setInvite] = useState(() => takeLaunchInvite());
  // An invite asks an Offline player to go online first; it never connects by itself.
  const [onboarding, setOnboarding] = useState<Onboarding | null>(() =>
    (initial.mode === 'online' && !initial.name && network.mode !== 'online') || (initial.mode !== 'online' && invite !== null)
      ? { error: null } : null);
  // Sign-in started from Go online: Online is not remembered until the account exists.
  const [pendingSignIn, setPendingSignIn] = useState(false);
  const previousStatus = useRef(account.status);
  const scoring = useScoreSubmission();
  const remote = useRemoteRoom();
  const party = usePartySession(network.mode === 'online');
  const [partyError, setPartyError] = useState<string | null>(null);
  // Game rooms this page already joined for the party; leaving one never pulls the player back in.
  const partyJoined = useRef(new Set<string>());
  // Each code join owns a generation: Back or a newer join abandons a lookup still on its way.
  const joinGeneration = useRef(0);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== 'neonfall.v1' && event.key !== null) return;
      setLanguage(loadLanguage());
      const next = loadNetworkPreference();
      setConnectivity(next.mode, next.name, accountStore.canRestore());
      setGuestTag(next.name);
      setPendingSignIn(false);
      setOnboarding(next.mode === 'online' && getConnectivity().mode !== 'online' ? { error: null } : null);
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = account.status;
    const step = onboardingStep({
      online: network.mode === 'online', named: network.name !== '', pending: pendingSignIn,
      previous, status: account.status,
    });
    if (step === 'keep') return;
    setPendingSignIn(false);
    if (step === 'persist') {
      saveNetworkPreference('online', network.name, true);
      return;
    }
    const error = account.error;
    setConnectivity('offline', network.name);
    // Page hide drops the account in memory only; a session that can still restore keeps Online saved.
    if (step === 'reopen' || !accountStore.canRestore()) saveNetworkPreference('offline', network.name);
    if (step === 'reopen') setOnboarding({ error });
  }, [account.status, account.error, network.mode, network.name, pendingSignIn]);

  const changeMode = (online: boolean, name = network.name) => {
    const clean = anonGuestTag(name);
    setPendingSignIn(false);
    if (online && !clean) {
      if (accountStore.canRestore()) {
        setConnectivity('online', '', true);
        saveNetworkPreference('online', '', true);
        setOnboarding(null);
      } else setOnboarding({ error: null });
      return;
    }
    setConnectivity(online ? 'online' : 'offline', clean);
    saveNetworkPreference(online ? 'online' : 'offline', clean);
    setGuestTag(clean);
    setOnboarding(null);
  };
  const cancelName = () => {
    setInvite(null);
    changeMode(false);
  };
  // Inside the click, so the Google popup keeps its user activation.
  const signInFromOnboarding = () => {
    setOnboarding(null);
    setPendingSignIn(true);
    previousStatus.current = accountStore.getSnapshot().status;
    setConnectivity('online', guestTag, true);
    accountStore.signIn();
  };

  useEffect(() => {
    if (invite === null || network.mode !== 'online' || pendingSignIn) return;
    setInvite(null);
    push({ name: 'remoteSetup', invite });
  }, [invite, network.mode, pendingSignIn, push]);
  const publicNameFor = (name: string): string => {
    const account = accountStore.getSnapshot().account;
    return account ? (isAccountName(account.leaderboardName) ? account.leaderboardName : '') : anonGuestTag(name);
  };
  const joinRemote = (code: string, name: string, role?: RoomJoinRole) => {
    const account = accountStore.getSnapshot().account;
    const publicName = publicNameFor(name);
    if (getConnectivity().mode !== 'online' || !publicName) return;
    if (!account) changeMode(true, name);
    const generation = ++joinGeneration.current;
    // A typed code or invite may name a party; public room rows and party games are always rooms.
    if (role === undefined) {
      setPartyError(null);
      const current = () => joinGeneration.current === generation && getConnectivity().mode === 'online';
      void party.join(code, publicName, current).then((result) => {
        if (result === 'cancelled' || !current()) return;
        if (result === 'party') push({ name: 'party' });
        else if (result === 'room') remote.join(code, publicName, role);
        else setPartyError(result);
      });
      return;
    }
    remote.join(code, publicName, role);
  };
  /** A party's game room: the reserved seat when this member has one, else a watcher's place. */
  const joinPartyGame = (code: string, role: RoomJoinRole) => {
    const publicName = publicNameFor(guestTag);
    if (getConnectivity().mode !== 'online' || !publicName) return;
    partyJoined.current.add(code);
    remote.clearError();
    remote.join(code, publicName, role);
  };
  const hostParty = async (): Promise<void> => {
    const publicName = publicNameFor(guestTag);
    if (getConnectivity().mode !== 'online' || !publicName) return;
    setPartyError(null);
    const message = await party.create(publicName);
    if (message) setPartyError(message);
    else push({ name: 'party' });
  };

  // Party members join their game as soon as it opens, and in a one-at-a-time event idle members watch it.
  const partyView = party.view;
  useEffect(() => {
    if (!partyView || screen.name !== 'party' || remote.joining) return;
    const mine = myPartyGame(partyView);
    const current = remote.room?.code ?? null;
    if (mine) {
      if (current !== mine.roomCode && !partyJoined.current.has(mine.roomCode)) joinPartyGame(mine.roomCode, 'player');
      return;
    }
    const live = livePartyGames(partyView);
    const first = live[0];
    if (current === null && partyView.event?.schedule === 'sequential' && first && !partyJoined.current.has(first.roomCode)) {
      joinPartyGame(first.roomCode, 'spectator');
    }
  });

  // A party that ends (closed by the host, or this member removed) returns to Online Play.
  useEffect(() => {
    if (!party.ended) return;
    setPartyError(party.ended);
    party.clearEnded();
    if (screen.name === 'party') back();
  }, [party, screen.name, back]);

  // The server decides when a room becomes a match, so the screen follows its lead.
  useEffect(() => {
    if (remote.room && (screen.name === 'remoteSetup' || screen.name === 'remoteHost' || screen.name === 'publicRooms')) push({ name: 'lobby' });
    if (!remote.room && !remote.joining && screen.name === 'lobby') {
      // A host closing the lobby sends everyone to Online Play, even from the public list.
      if (remote.lobbyClosed) backTo('remoteSetup', { name: 'remoteSetup' });
      else back();
    }
  }, [remote.room, remote.joining, remote.lobbyClosed, screen.name, push, back, backTo]);

  const backend = BACKEND_SCREENS.includes(screen.name);
  useEffect(() => {
    if (network.mode === 'offline' && backend) home();
  }, [network.mode, backend, home]);

  // Leaving drops the room; the lobby then returns to wherever it was opened from.
  const leaveRoom = () => {
    remote.leave();
    remote.clearError();
  };
  const leaveOnlinePlay = () => {
    joinGeneration.current++;
    remote.leave();
    remote.clearError();
    back();
  };

  const hostRoom = () => { remote.clearError(); push({ name: 'remoteHost' }); };
  const visibleScreen: Screen = network.mode === 'offline' && backend ? HOME : screen;

  const isHost = remote.room?.players.some((player) => player.id === remote.localPlayerId && player.host) ?? false;
  const roomPlayers = remote.room?.players;
  const identities = useMemo(() => roomTagIdentities(roomPlayers ?? []), [roomPlayers]);
  const partyProgress = partyRoomProgress(party.view, remote.room?.code, party.offsetMs);
  if (network.mode === 'online' && remote.tactics && remote.room?.phase !== 'lobby' &&
    remote.room?.roundId === remote.tactics.state.matchId) {
    return (
      <TagIdentityProvider value={identities}>
      <RemoteTacticsScreen
        key={remote.tactics.state.matchId}
        tactics={remote.tactics}
        draft={remote.tacticsDraft}
        localPlayerId={remote.localPlayerId}
        isHost={isHost}
        connected={remote.connected}
        maintenance={remote.room?.maintenance === true}
        advanced={remote.room.tactics?.advanced === true}
        error={remote.error}
        roomPlayers={remote.room.players}
        lobbyRevision={remote.room.lobbyRevision}
        feedback={remote.feedback}
        onFeedback={remote.sendLobbyFeedback}
        onTurn={remote.sendTacticsTurn}
        onDraft={remote.sendTacticsDraft}
        onReturnToLobby={remote.returnToLobby}
        onQuit={leaveRoom}
      />
      </TagIdentityProvider>
    );
  }

  if (network.mode === 'online' && remote.started && remote.session) {
    return (
      <TagIdentityProvider value={identities}>
      <RemoteGameScreen
        score={remote.score}
        session={remote.session}
        started={remote.started}
        onQuit={leaveRoom}
        onReturnToLobby={remote.returnToLobby}
        isHost={isHost}
        connected={remote.connected}
        maintenance={remote.room?.maintenance === true}
        error={remote.error}
        botAssisted={remote.room?.botAssisted ?? false}
        results={remote.room?.phase === 'results' && remote.room.roundId === remote.started.config.matchId}
        {...(remote.room?.tournament ? { tournament: remote.room.tournament }
          : partyProgress ? { tournament: partyProgress } : {})}
      />
      </TagIdentityProvider>
    );
  }

  // Outside AppRoutes, so the scene keeps drifting across menu navigation instead of restarting.
  return <>
    {!MATCH_SCREENS.includes(visibleScreen.name) && <BackdropCanvas className={backdropStyles.backdrop} />}
    <AppRoutes
      screen={visibleScreen}
      nav={nav}
      network={network}
      onboarding={onboarding}
      onSignIn={signInFromOnboarding}
      invite={invite}
      cancelName={cancelName}
      guestTag={guestTag}
      changeMode={changeMode}
      scoring={scoring}
      remote={remote}
      joinRemote={joinRemote}
      rejoinRemote={(ticket) => remote.rejoin(ticket)}
      leaveRoom={leaveRoom}
      leaveOnlinePlay={leaveOnlinePlay}
      hostRoom={hostRoom}
      party={party}
      partyError={partyError}
      hostParty={hostParty}
      joinPartyGame={joinPartyGame}
    />
  </>;
}

interface AppRoutesProps {
  screen: Screen;
  nav: NavigationActions<Screen>;
  network: ReturnType<typeof getConnectivity>;
  onboarding: Onboarding | null;
  onSignIn: () => void;
  invite: string | null;
  cancelName: () => void;
  guestTag: string;
  changeMode: (online: boolean, name?: string) => void;
  scoring: ReturnType<typeof useScoreSubmission>;
  remote: ReturnType<typeof useRemoteRoom>;
  joinRemote: (code: string, name: string, role?: RoomJoinRole) => void;
  rejoinRemote: (ticket: RoomResumeTicket) => void;
  leaveRoom: () => void;
  leaveOnlinePlay: () => void;
  hostRoom: () => void;
  party: PartySession;
  partyError: string | null;
  hostParty: () => Promise<void>;
  joinPartyGame: (code: string, role: RoomJoinRole) => void;
}

function AppRoutes(props: AppRoutesProps) {
  const { screen, nav, guestTag, scoring, remote,
    joinRemote, rejoinRemote, leaveRoom, leaveOnlinePlay, hostRoom, party, partyError, joinPartyGame } = props;
  const back = () => nav.back();
  switch (screen.name) {
    case 'settings':
      return <SettingsScreen onBack={back} />;
    case 'help':
      return <HelpScreen onBack={back} />;
    case 'about': {
      const aboutHint = (focus: AboutFocus) => (current: Screen): Screen => (current.name === 'about' ? { ...current, focus } : current);
      return <AboutScreen network={props.network} {...(screen.focus ? { focus: screen.focus } : {})} onBack={back}
        onCredits={() => nav.push({ name: 'credits' }, aboutHint('credits'))}
        onLegal={() => nav.push({ name: 'legal' }, aboutHint('legal'))}
        onPrivacy={() => nav.push({ name: 'privacy' }, aboutHint('privacy'))}
        onServerStatus={() => { if (getConnectivity().mode === 'online') nav.push({ name: 'serverStatus' }, aboutHint('serverStatus')); }} />;
    }
    case 'credits':
      return <CreditsScreen onBack={back}
        onNotices={() => nav.push({ name: 'licenseNotices' }, (current) => (current.name === 'credits' ? { ...current, focus: 'notices' } : current))}
        focusNotices={screen.focus === 'notices'} />;
    case 'legal':
      return <LegalScreen onBack={back} />;
    case 'privacy':
      return <PrivacyScreen onBack={back} />;
    case 'serverStatus':
      return <ServerStatusScreen onBack={back} />;
    case 'licenseNotices':
      return <LicenseNoticesScreen onBack={back} />;
    case 'leaderboard':
      return <LeaderboardScreen {...(screen.initialBoard ? { initialBoard: screen.initialBoard } : {})}
        {...(screen.returnTo ? { returnTo: screen.returnTo } : {})}
        onBack={(mode) => nav.back((parent) => (parent.name === 'daily' ? { ...parent, mode, focusLeaderboard: true } : parent))}
        onReplay={(selection) => nav.push({ name: 'leaderboardReplay', selection })} />;
    case 'leaderboardReplay':
      return <ReplayScreen selection={screen.selection}
        onBack={() => nav.back((parent) => (parent.name === 'leaderboard' ? { name: 'leaderboard', returnTo: screen.selection } : parent))} />;
    case 'daily':
    case 'dailyGame':
      return <DailyScreens screen={screen} nav={nav} scoring={scoring} />;
    case 'localSetup':
      return (
        <LocalSetupScreen
          {...(screen.mode ? { initialMode: screen.mode } : {})}
          {...(screen.request ? { initialRequest: screen.request } : {})}
          {...(screen.tacticsAdvanced ? { initialTacticsAdvanced: true } : {})}
          onBack={back}
          onStart={(request) => nav.push({ name: 'game', request },
            (current) => (current.name === 'localSetup' ? { name: 'localSetup', request } : current))}
          onStartTactics={(game) => nav.push({ name: 'tactics', game, key: Date.now() },
            (current) => (current.name === 'localSetup'
              ? { name: 'localSetup', mode: 'tactics', ...(game.advanced ? { tacticsAdvanced: true } : {}) } : current))}
        />
      );
    case 'remoteSetup':
    case 'remoteHost':
    case 'publicRooms':
      return (
        <RemoteSetupScreen
          gamerTag={guestTag}
          hosting={screen.name === 'remoteHost'}
          {...(screen.name === 'remoteSetup' && screen.invite ? { invite: screen.invite } : {})}
          joining={remote.joining}
          joinError={partyError ?? remote.error}
          onJoin={joinRemote}
          onRejoin={rejoinRemote}
          onHost={hostRoom}
          {...(party.active ? { onBackToParty: () => nav.push({ name: 'party' }) } : {})}
          onBack={leaveOnlinePlay}
        />
      );
    case 'party':
      return <PartyScreen session={party} roomCode={remote.room?.code ?? null}
        onPlay={(code) => joinPartyGame(code, 'player')}
        onWatch={(code) => joinPartyGame(code, 'spectator')}
        onLeave={() => {
          party.leave();
          if (remote.room) leaveRoom();
          nav.back();
        }} />;
    case 'lobby':
      return remote.room ? (
        <LobbyScreen
          room={remote.room}
          localPlayerId={remote.localPlayerId}
          connected={remote.connected}
          error={remote.error}
          onConfigure={remote.configure}
          onSpectator={remote.setSpectator}
          onAddBot={remote.addBot}
          onRemoveBot={remote.removeBot}
          onKick={remote.kick}
          onStart={remote.startMatch}
          onReady={remote.setReady}
          feedback={remote.feedback}
          onFeedback={remote.sendLobbyFeedback}
          onLeave={leaveRoom}
        />
      ) : (
        <RemoteSetupScreen
          gamerTag={guestTag}
          joining={remote.joining}
          joinError={remote.error}
          onJoin={joinRemote}
          onRejoin={rejoinRemote}
          onHost={hostRoom}
          onBack={leaveRoom}
        />
      );
    case 'game':
      return <GameScreen request={screen.request} onQuit={back} scoring={scoring} />;
    case 'tactics':
      return <TacticsGameScreen key={screen.key} initial={screen.game}
        onPlayAgain={(game) => nav.replace({ name: 'tactics', game, key: Date.now() })}
        onQuit={back} />;
    case 'tournament':
      return <TournamentScreen remote={remote} onBack={() => { if (remote.room?.tournament) leaveRoom(); back(); }}
        onJoin={(code, role) => joinRemote(code, guestTag, role)}
        onReplay={(selection) => nav.push({ name: 'tournamentReplay', ...selection })} />;
    case 'tournamentReplay':
      return <TournamentReplayScreen selection={screen} onBack={back} />;
    case 'profile':
      return <ProfileScreen onBack={back} />;
    default:
      return <AppTitleScreen {...props} />;
  }
}

function DailyScreens({ screen, nav, scoring }: {
  screen: Extract<Screen, { name: 'daily' | 'dailyGame' }>;
  nav: AppRoutesProps['nav'];
  scoring: AppRoutesProps['scoring'];
}) {
  switch (screen.name) {
    case 'daily':
      return <DailyChallengeScreen initialMode={screen.mode ?? 'ultra'}
        focusLeaderboard={screen.focusLeaderboard ?? false}
        onBack={() => nav.back()}
        onStart={(attempt) => nav.push({ name: 'dailyGame', attempt })}
        onLeaderboard={(mode) => nav.push({ name: 'leaderboard', initialBoard: { kind: 'daily', day: 'today', mode } })} />;
    case 'dailyGame':
      return <GameScreen request={dailyMatchRequest(screen.attempt.challenge)} daily={screen.attempt}
        onQuit={() => nav.back((parent) => (parent.name === 'daily' ? { ...parent, mode: screen.attempt.challenge.mode } : parent))}
        scoring={scoring} />;
  }
}

function AppTitleScreen({
  screen, nav, network, onboarding, onSignIn, invite, cancelName, changeMode, remote, scoring, party, partyError, hostParty,
}: AppRoutesProps) {
  const title = screen.name === 'title' ? screen : HOME as Extract<Screen, { name: 'title' }>;
  const online = (open: () => void) => () => { if (getConnectivity().mode === 'online') open(); };
  return <TitleScreen
    view={title.view}
    onOpen={(view) => nav.push({ name: 'title', view, ...(title.blockGeometry ? { blockGeometry: title.blockGeometry } : {}) })}
    onBack={() => nav.back()}
    {...(title.soloFocus ? { soloFocus: title.soloFocus } : {})}
    network={network}
    onboarding={onboarding}
    onSignIn={onSignIn}
    {...(invite ? { invite } : {})}
    onChangeMode={changeMode}
    onCancelName={cancelName}
    scoreStatus={scoreStatusText(remote.score?.status ?? scoring.status)}
    scorePending={['submitting', 'verifying'].includes((remote.score?.status ?? scoring.status).state)}
    blockGeometry={title.blockGeometry ?? 'planar'}
    onBlockGeometryChange={(blockGeometry) => nav.replace({ ...title, blockGeometry })}
    onStartSolo={(mode, blockGeometry, chillLevel) => {
      remote.clearScore();
      nav.push(
        { name: 'game', request: soloRequest(mode, chillLevel, blockGeometry) },
        titleHint({ soloFocus: mode, blockGeometry }),
      );
    }}
    onLocalMultiplayer={() => { remote.clearScore(); nav.push({ name: 'localSetup' }); }}
    onRemoteMultiplayer={online(() => { remote.clearError(); nav.push({ name: 'remoteSetup' }); })}
    onParty={() => {
      if (getConnectivity().mode !== 'online') return;
      if (party.active) nav.push({ name: 'party' });
      else return hostParty();
    }}
    partyCode={party.active ? party.code : null}
    partyError={partyError}
    onSettings={() => nav.push({ name: 'settings' })}
    onHelp={() => nav.push({ name: 'help' })}
    onAbout={() => nav.push({ name: 'about' }, titleHint({ focus: 'about' }))}
    focusAbout={title.focus === 'about'}
    focusDaily={title.focus === 'daily'}
    focusTournament={title.focus === 'tournament'}
    focusGamerTag={title.focus === 'gamerTag'}
    onProfile={online(() => nav.push({ name: 'profile' }, titleHint({ focus: 'gamerTag' })))}
    onTournament={online(() => { remote.clearError(); nav.push({ name: 'tournament' }, titleHint({ focus: 'tournament' })); })}
    focusLeaderboard={title.focus === 'leaderboard'}
    onDailyChallenge={online(() => { remote.clearScore(); nav.push({ name: 'daily' }, titleHint({ focus: 'daily' })); })}
    onLeaderboard={online(() => nav.push({ name: 'leaderboard' }, titleHint({ focus: 'leaderboard' })))}
  />;
}
