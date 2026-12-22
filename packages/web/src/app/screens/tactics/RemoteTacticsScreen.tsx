import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isTacticsFinished, tacticsCurrentPlayer, tacticsHistory, TACTICS_TURN_SECONDS, type TacticsTurn,
} from '@neonfall/core/engine/tactics';
import { decodeTacticsView, parseTacticsReplay, type LobbyFeedbackPreset, type RoomPlayer, type TacticsMove } from '@neonfall/core/net';
import type { LobbyFeedbackView } from '@/net/RemoteSession';
import { translate, translateLabel } from '@/i18n';
import { PILOT_COLORS } from '@/render/theme';
import { LeaveOverlay, OnlineMenuOverlay } from '../../hud/Overlay';
import hud from '../../hud/Overlay.module.css';
import { loadSettings, saveSettings } from '../../persistence';
import { cpuStepMs, watchedDraft, type TacticsDraft } from '../../tactics/draft';
import { outcomeText } from '../../tactics/outcomeText';
import { TacticsPlayback } from '../../tactics/TacticsPlayback';
import { TacticsTable, seatName, type TacticsSeatView } from '../../tactics/TacticsTable';
import { useTagIdentities } from '../../account/gamerTagIdentity';
import { tacticsSound, useTacticsAudio } from '../../tactics/useTacticsAudio';
import { useTurnAnimation } from '../../tactics/useTurnAnimation';
import type { RemoteTactics } from '../online/useRemoteRoom';
import { FeedbackChooser } from '../online/FeedbackChooser';
import { tacticsSays } from '../../tactics/tacticsSay';
import { Overlay, TacticsResults } from './TacticsGameScreen';
import styles from '../../tactics/TacticsTable.module.css';

interface RemoteTacticsScreenProps {
  tactics: RemoteTactics;
  draft: { matchId: string; move: TacticsMove } | null;
  localPlayerId: string | null;
  isHost: boolean;
  connected: boolean;
  maintenance: boolean;
  /** The room hides the points and dynamics previews while a piece is steered. */
  advanced: boolean;
  error: string | null;
  /** The room's members and revision, for Say presets. */
  roomPlayers: readonly RoomPlayer[];
  lobbyRevision: number;
  feedback: LobbyFeedbackView;
  onFeedback: (preset: LobbyFeedbackPreset) => boolean;
  onTurn: (move: TacticsMove) => boolean;
  onDraft: (move: TacticsMove) => void;
  onReturnToLobby: () => void;
  onQuit: () => void;
}

/** The server owns the game: this screen steers the local seat's turns and shows everyone else's. */
export function RemoteTacticsScreen({
  tactics, draft, localPlayerId, isHost, connected, maintenance, advanced, error, roomPlayers, lobbyRevision, feedback, onFeedback,
  onTurn, onDraft, onReturnToLobby, onQuit,
}: RemoteTacticsScreenProps) {
  const { state, receivedAt } = tactics;
  const view = useMemo(() => decodeTacticsView(state.view), [state.view]);
  const identities = useTagIdentities();
  const seats = useMemo<TacticsSeatView[]>(() => state.seats.map((seat, index) => {
    const identity = identities?.get(seat.playerId);
    return {
      name: seat.name,
      ...(identity ? { identity } : {}),
      color: PILOT_COLORS[index % PILOT_COLORS.length] as string,
      bot: seat.bot !== undefined || seat.substitute,
    };
  }), [state.seats, identities]);
  const [menu, setMenu] = useState<'closed' | 'menu' | 'leave' | 'say'>('closed');
  // The revision the Say chooser opened on: any later change to the room closes it, as in the lobby.
  const [sayRevision, setSayRevision] = useState<number | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [submitted, setSubmitted] = useState(-1);
  const [now, setNow] = useState(() => performance.now());
  const [cpuStep, setCpuStep] = useState(0);
  const [settings, setSettings] = useState(loadSettings);
  // The room's menu never pauses the game, so neither does it pause the music.
  const play = useTacticsAudio(settings, false);
  const animation = useTurnAnimation();
  const animating = animation.playing !== null;

  const finished = view ? isTacticsFinished(view) : false;
  const current = view ? tacticsCurrentPlayer(view) : 0;
  const currentSeat = state.seats[current];
  const mine = state.seats.findIndex((seat) => seat.playerId === localPlayerId);
  const cpuTurn = !!currentSeat && (currentSeat.bot !== undefined || currentSeat.substitute);
  // The server starts the turn only after the last one's animation, even when this device shows none.
  const readyAt = state.remainingMs === null ? receivedAt
    : receivedAt + Math.max(0, state.remainingMs - TACTICS_TURN_SECONDS * 1000);
  const waiting = readyAt > receivedAt && now < readyAt;
  useEffect(() => {
    const wait = readyAt - performance.now();
    if (wait <= 0) return;
    const timer = window.setTimeout(() => setNow(performance.now()), wait);
    return () => window.clearTimeout(timer);
  }, [readyAt]);
  const active = !!view && !finished && connected && !maintenance && mine === current && !cpuTurn && submitted !== view.turn &&
    !animating && !waiting;

  // Every state the server sends settles any pending submission, including one it rejected.
  useEffect(() => setSubmitted(-1), [state]);

  // Each landed turn sounds once; the first state after joining or reconnecting is only catch-up.
  // A single landed turn also plays its burn or clear out from the board it was dropped on,
  // while the server holds the next turn's clock for the same time.
  const heardTurn = useRef<number | null>(null);
  const heardGrid = useRef(view?.grid ?? null);
  const { start: animate } = animation;
  useEffect(() => {
    if (!view) return;
    if (heardTurn.current !== null && view.turn > heardTurn.current && state.last) {
      play(tacticsSound(state.last.outcome));
      if (view.turn === heardTurn.current + 1 && heardGrid.current) animate(heardGrid.current, state.last.outcome);
    }
    heardTurn.current = view.turn;
    heardGrid.current = view.grid;
  }, [view, state.last, play, animate]);

  useEffect(() => {
    if (state.remainingMs === null) return;
    const timer = window.setInterval(() => setNow(performance.now()), 250);
    return () => window.clearInterval(timer);
  }, [state.remainingMs]);
  const clockSeconds = state.remainingMs === null ? undefined
    : Math.min(TACTICS_TURN_SECONDS, Math.max(0, TACTICS_TURN_SECONDS - (state.remainingMs - (now - receivedAt)) / 1000));

  const relayed = view && draft?.matchId === state.matchId && draft.move.turn === view.turn ? draft.move : null;
  // A CPU announces its whole path at once, so it is played out step by step.
  useEffect(() => {
    setCpuStep(0);
    if (!relayed || !cpuTurn) return;
    const interval = cpuStepMs(relayed.path.length);
    const timers = relayed.path.map((_, index) => window.setTimeout(() => setCpuStep(index + 1), (index + 1) * interval));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [relayed, cpuTurn]);
  const preview = useMemo<TacticsDraft | null>(() => {
    // The local seat's own dropped piece is awaiting the server, so nothing snaps back to spawn.
    if (!view || active || (mine === current && submitted === view.turn)) return null;
    return watchedDraft(view, finished, relayed as TacticsTurn | null, cpuTurn ? cpuStep : relayed?.path.length ?? 0);
  }, [view, relayed, active, mine, current, submitted, finished, cpuTurn, cpuStep]);
  const replay = useMemo(() => parseTacticsReplay(state.replay), [state.replay]);
  const says = useMemo(() => tacticsSays(feedback.messages, state.seats, roomPlayers), [feedback.messages, state.seats, roomPlayers]);
  const history = useMemo(() => (replay ? tacticsHistory(replay.config, replay.turns) : null), [replay]);

  useEffect(() => {
    if (!finished) {
      setReviewing(false);
      setReplaying(false);
    }
  }, [finished]);

  if (!view) return <p className={styles.status} role="alert">{translate('The server sent an invalid match snapshot.')}</p>;

  const last = state.last ? outcomeText(state.last.outcome, seats, state.last.heatBefore) : '';
  let turnText = '';
  if (!finished && currentSeat) {
    turnText = active ? translate('Your turn')
      : currentSeat.substitute ? translate('{{name}} is away; a CPU is playing for them.', { name: seatName(seats[current]) })
        : translate("{{name}}'s turn", { name: seatName(seats[current]) });
  }
  const connection = error ? translateLabel(error) : maintenance ? translate('Updating room server…')
    : connected ? '' : translate('Reconnecting...');
  const menuOpen = menu !== 'closed';
  const me = roomPlayers.find((player) => player.id === localPlayerId);
  const canSay = connected && !maintenance && !!me?.connected && !me.bot;
  const openSay = () => { setSayRevision(lobbyRevision); setMenu('say'); };

  if (finished && replaying && history && replay) {
    return <TacticsPlayback history={history} turns={replay.turns} seats={seats} play={play} onClose={() => setReplaying(false)} />;
  }

  return (
    <TacticsTable state={view} seats={seats} controls={!menuOpen && (!finished || reviewing || animating)} active={active && !menuOpen}
      animation={animation.playing} advanced={advanced} landed={animation.landed}
      preview={preview} timed={!finished} clockSeconds={clockSeconds ?? 0}
      status={[connection, last, turnText].filter(Boolean).join(' ')}
      onDraft={(next) => onDraft({
        turn: next.turn, pick: next.pick, fromHold: next.fromHold, path: [...next.path],
        ...(next.action === 'burn' ? { burn: true } : next.action === 'blow' ? { blow: true } : {}),
      })}
      onHold={() => play('hold')}
      onSubmit={(turn) => {
        const move = {
          turn: turn.turn, pick: turn.pick, fromHold: turn.fromHold, path: [...turn.path],
          ...(turn.burn ? { burn: true } : turn.blow ? { blow: true } : {}),
        };
        if (onTurn(move)) setSubmitted(turn.turn);
      }}
      {...(finished ? { menuLabel: translate('Results') } : {})}
      onMenu={() => (finished ? setReviewing(false) : setMenu('menu'))}
      says={says} sayOpen={menu === 'say'} {...(canSay ? { onSay: openSay } : {})}>
      {menu === 'menu' && !finished && (
        <OnlineMenuOverlay spectator={mine < 0} settings={settings}
          onSettingsChange={(next) => { setSettings(next); saveSettings(next); }}
          {...(canSay ? { onSay: openSay } : {})}
          onClose={() => setMenu('closed')} onLeave={() => setMenu('leave')} />
      )}
      {menu === 'say' && <FeedbackChooser allowed={canSay && sayRevision === lobbyRevision} canSend={feedback.canSend}
        onSend={onFeedback} onClose={() => { setSayRevision(null); setMenu('closed'); }} />}
      {menu === 'leave' && !finished && <LeaveOverlay onLeave={onQuit} onStay={() => setMenu('closed')} />}
      {finished && !reviewing && !animating && state.stats && (
        <Overlay id="tactics-online-results" restoreFocus={false} onBack={onQuit}>
          <TacticsResults view={view} stats={state.stats} seats={seats} />
          <div className={hud.actions}>
            <button type="button" className={hud.button} disabled={!isHost || !connected} onClick={onReturnToLobby}>
              {translate(isHost ? 'Back to lobby' : 'Waiting for host')}
            </button>
            <button type="button" className={`${hud.button} ${hud.secondary}`} disabled={!history}
              onClick={() => setReplaying(true)}>{translate('Replay')}</button>
            <button type="button" className={`${hud.button} ${hud.secondary}`} onClick={() => setReviewing(true)}>{translate('See the board')}</button>
            <button type="button" className={`${hud.button} ${hud.secondary}`} onClick={onQuit}>{translate('Back')}</button>
          </div>
          {!history && <p className={hud.subtitle}>{translate('Replay is not available for this game.')}</p>}
        </Overlay>
      )}
    </TacticsTable>
  );
}
