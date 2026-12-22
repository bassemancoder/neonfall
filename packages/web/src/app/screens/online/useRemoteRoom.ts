import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotDifficulty } from '@neonfall/core/engine/bots';
import type { MatchConfig, PlayerId } from '@neonfall/core/game';
import type { LobbyFeedbackPreset, RoomJoinRole, RoomLeaderboardEligibility, RoomSettings, RoomState, ScoreSubmissionStatus, TacticsMove, TacticsRoundState } from '@neonfall/core/net';
import { scoreScopeFor } from '@neonfall/core/net';
import { RemoteSession, type LobbyFeedbackView, type RemoteRoomState } from '@/net/RemoteSession';
import { getConnectivity, subscribeConnectivity } from '@/net/connectivity';
import type { RoomResumeTicket } from '@/net/roomResume';

export interface RemoteStarted {
  config: MatchConfig;
  localPlayerId: PlayerId;
  snapshotHz: number;
  /** Watching rather than playing: the game screen binds no input at all. */
  spectator: boolean;
  leaderboardEligibility?: RoomLeaderboardEligibility;
}

export interface RemoteTactics {
  state: TacticsRoundState;
  /** `performance.now()` at receipt, so the turn clock can count down locally. */
  receivedAt: number;
}

export interface RemoteRoom {
  score: { matchId: string; status: ScoreSubmissionStatus } | null;
  feedback: LobbyFeedbackView;
  session: RemoteSession | null;
  room: RemoteRoomState | null;
  started: RemoteStarted | null;
  tactics: RemoteTactics | null;
  /** The current player's steering, relayed so everyone sees the live ghost. */
  tacticsDraft: { matchId: string; move: TacticsMove } | null;
  sendTacticsTurn: (move: TacticsMove) => boolean;
  sendTacticsDraft: (move: TacticsMove) => void;
  connected: boolean;
  joining: boolean;
  lobbyClosed: boolean;
  error: string | null;
  localPlayerId: PlayerId | null;
  join: (code: string, gamerTag: string, role?: RoomJoinRole) => void;
  rejoin: (ticket: RoomResumeTicket) => void;
  configure: (settings: RoomSettings) => void;
  setReady: (ready: boolean) => void;
  sendLobbyFeedback: (preset: LobbyFeedbackPreset) => boolean;
  startMatch: () => void;
  returnToLobby: () => void;
  setSpectator: (playerId: PlayerId, spectator: boolean) => void;
  addBot: (difficulty: BotDifficulty) => void;
  removeBot: (playerId: PlayerId) => void;
  kick: (playerId: PlayerId, lobbyRevision: number) => void;
  leave: () => void;
  clearError: () => void;
  clearScore: () => void;
}

/** Owns the socket for the lobby screens and hands the started match to the game screen. */
export function useRemoteRoom(): RemoteRoom {
  const sessionRef = useRef<RemoteSession | null>(null);
  const [room, setRoom] = useState<RemoteRoomState | null>(null);
  const [started, setStarted] = useState<RemoteStarted | null>(null);
  const [tactics, setTactics] = useState<RemoteTactics | null>(null);
  const [tacticsDraft, setTacticsDraft] = useState<RemoteRoom['tacticsDraft']>(null);
  const tacticsRef = useRef<RemoteTactics | null>(null);
  const lastDraftSent = useRef(0);
  const pendingDraft = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [connected, setConnected] = useState(false);
  const [joining, setJoining] = useState(false);
  const [lobbyClosed, setLobbyClosed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [score, setScore] = useState<RemoteRoom['score']>(null);
  const [feedback, setFeedback] = useState<LobbyFeedbackView>({ messages: [], canSend: false });
  const [localPlayerId, setLocalPlayerId] = useState<PlayerId | null>(null);
  // The roster says who is watching, and it can change right up until the match starts.
  const spectating = useRef(false);
  const hosting = useRef(false);
  const assisted = useRef(false);
  const expectedScore = useRef<string | null>(null);
  const startedRef = useRef<RemoteStarted | null>(null);
  const roomPhase = useRef<RoomState['phase'] | null>(null);

  useEffect(() => {
    if (score?.status.state !== 'submitting') return;
    const timer = setTimeout(() => setScore((current) =>
      current === score ? { ...current, status: { state: 'unknown' } } : current,
    ), 10_000);
    return () => clearTimeout(timer);
  }, [score]);

  const clearTactics = useCallback(() => {
    tacticsRef.current = null;
    if (pendingDraft.current) clearTimeout(pendingDraft.current);
    pendingDraft.current = null;
    setTactics(null);
    setTacticsDraft(null);
  }, []);

  useEffect(() => {
    const refreshFeedback = () => {
      if (!document.hidden) sessionRef.current?.refreshLobbyFeedback();
    };
    document.addEventListener('visibilitychange', refreshFeedback);
    const unsubscribe = subscribeConnectivity(() => {
      if (getConnectivity().mode !== 'offline') return;
      sessionRef.current?.dispose();
      sessionRef.current = null;
      roomPhase.current = null;
      setLobbyClosed(false);
      startedRef.current = null;
      expectedScore.current = null;
      setRoom(null);
      setStarted(null);
      clearTactics();
      setConnected(false);
      setJoining(false);
      setLocalPlayerId(null);
      setScore((current) => current?.status.state === 'submitting' ? { ...current, status: { state: 'unknown' } } : current);
    });
    return () => {
      document.removeEventListener('visibilitychange', refreshFeedback);
      unsubscribe();
      sessionRef.current?.dispose();
      roomPhase.current = null;
      sessionRef.current = null;
      clearTactics();
    };
  }, [clearTactics]);

  const join = useCallback((code: string, gamerTag: string, role?: RoomJoinRole, recovery?: RoomResumeTicket) => {
    sessionRef.current?.dispose();
    roomPhase.current = null;
    setLobbyClosed(false);
    startedRef.current = null;
    expectedScore.current = null;
    spectating.current = false;
    hosting.current = false;
    assisted.current = false;
    setRoom(null);
    setLocalPlayerId(null);
    setError(null);
    setStarted(null);
    setScore(null);
    clearTactics();
    setJoining(true);

    const session = new RemoteSession({
      onRoom: (next) => {
        if (sessionRef.current !== session) return;
        roomPhase.current = next.phase;
        setJoining(false);
        setRoom(next);
        setLocalPlayerId(session.localPlayerId);
        const me = next.players.find((player) => player.id === session.localPlayerId);
        spectating.current = me?.spectator ?? false;
        hosting.current = me?.host ?? false;
        assisted.current = next.botAssisted ?? false;
        const active = startedRef.current;
        if (active && active.config.matchId === next.roundId && next.leaderboardEligibility) {
          const updated = { ...active, leaderboardEligibility: next.leaderboardEligibility };
          startedRef.current = updated;
          setStarted(updated);
          expectedScore.current = !assisted.current && next.leaderboardEligibility.state === 'eligible' &&
            next.leaderboardEligibility.recipientId === session.localPlayerId ? active.config.matchId : null;
        }
        if (assisted.current && next.roundId) {
          expectedScore.current = null;
          setScore({ matchId: next.roundId, status: { state: 'result', result: { accepted: false, rank: null, reason: 'ineligible' } } });
        }
        if (next.phase === 'lobby' ||
          (startedRef.current && startedRef.current.config.matchId !== next.roundId)) {
          startedRef.current = null;
          expectedScore.current = null;
          setStarted(null);
          setScore(null);
        }
        if (next.phase === 'lobby' || (tacticsRef.current && tacticsRef.current.state.matchId !== next.roundId)) {
          clearTactics();
        }
      },
      onTacticsState: (state) => {
        if (sessionRef.current !== session) return;
        const next = { state, receivedAt: performance.now() };
        tacticsRef.current = next;
        setTactics(next);
        // A new turn makes any relayed steering obsolete.
        setTacticsDraft((current) => current && current.matchId === state.matchId ? null : current);
      },
      onTacticsDraft: (matchId, move) => {
        if (sessionRef.current !== session || tacticsRef.current?.state.matchId !== matchId) return;
        if (move.turn !== tacticsRef.current.state.view.turn) return;
        setTacticsDraft({ matchId, move });
      },
      onStarted: (config, playerId, snapshotHz, leaderboardEligibility) => {
        if (sessionRef.current !== session) return;
        const ownsScore = leaderboardEligibility ? leaderboardEligibility.state === 'eligible' && leaderboardEligibility.recipientId === playerId
          : hosting.current && scoreScopeFor(config) !== null;
        expectedScore.current = !assisted.current && ownsScore ? config.matchId : null;
        setScore(assisted.current ? { matchId: config.matchId, status: { state: 'result',
          result: { accepted: false, rank: null, reason: 'ineligible' } } } : null);
        setError(null);
        const next: RemoteStarted = {
          config,
          localPlayerId: playerId,
          snapshotHz,
          spectator: spectating.current,
          ...(leaderboardEligibility ? { leaderboardEligibility } : {}),
        };
        startedRef.current = next;
        setStarted(next);
      },
      onSnapshot: () => {
        // The game screen subscribes once the match starts.
      },
      onEnded: (matchId) => {
        if (sessionRef.current !== session) return;
        if (matchId === expectedScore.current) {
          setScore((current) => current?.matchId === matchId ? current : { matchId, status: { state: 'submitting' } });
        }
      },
      onError: (message) => {
        if (sessionRef.current === session) setError(message);
      },
      onScoreStatus: (matchId, status) => {
        if (sessionRef.current === session) setScore({ matchId, status });
      },
      onLobbyFeedback: (view) => {
        if (sessionRef.current === session) setFeedback(view);
      },
      onConnectionChange: (next) => {
        if (sessionRef.current !== session) return;
        setConnected(next);
        // Errors from before a reconnect describe the previous connection.
        if (next) setError(null);
      },
      onTerminated: (message, code) => {
        if (sessionRef.current !== session) return;
        setLobbyClosed(code === 'roomNotFound' && roomPhase.current === 'lobby');
        roomPhase.current = null;
        sessionRef.current = null;
        startedRef.current = null;
        expectedScore.current = null;
        spectating.current = false;
        hosting.current = false;
        setRoom(null);
        setStarted(null);
        clearTactics();
        setConnected(false);
        setJoining(false);
        setLocalPlayerId(null);
        setError(message);
        setScore((current) => current?.status.state === 'submitting' ? { ...current, status: { state: 'unknown' } } : current);
      },
    });

    sessionRef.current = session;
    if (recovery) session.rejoin(recovery);
    else session.join(code, gamerTag, role);
  }, [clearTactics]);

  const leave = useCallback(() => {
    sessionRef.current?.leave();
    sessionRef.current = null;
    roomPhase.current = null;
    setLobbyClosed(false);
    startedRef.current = null;
    expectedScore.current = null;
    spectating.current = false;
    hosting.current = false;
    setRoom(null);
    setStarted(null);
    clearTactics();
    setConnected(false);
    setJoining(false);
    setLocalPlayerId(null);
    setScore((current) => current?.status.state === 'submitting' ? { ...current, status: { state: 'unknown' } } : current);
  }, [clearTactics]);

  const returnToLobby = useCallback(() => {
    const matchId = startedRef.current?.config.matchId ?? tacticsRef.current?.state.matchId;
    if (!matchId || !hosting.current) {
      setError('Only the host can return the room to the lobby.');
      return;
    }
    sessionRef.current?.returnToLobby(matchId);
  }, []);

  const sendTacticsTurn = useCallback((move: TacticsMove) => {
    const matchId = tacticsRef.current?.state.matchId;
    if (pendingDraft.current) clearTimeout(pendingDraft.current);
    pendingDraft.current = null;
    return !!matchId && (sessionRef.current?.sendTactics('tacticsTurn', matchId, move) ?? false);
  }, []);

  // Drafts are cosmetic, so a burst of key presses collapses to at most about eight a second.
  const sendTacticsDraft = useCallback((move: TacticsMove) => {
    const matchId = tacticsRef.current?.state.matchId;
    if (!matchId) return;
    if (pendingDraft.current) clearTimeout(pendingDraft.current);
    const send = () => {
      pendingDraft.current = null;
      lastDraftSent.current = performance.now();
      sessionRef.current?.sendTactics('tacticsDraft', matchId, move);
    };
    const wait = lastDraftSent.current + 125 - performance.now();
    if (wait <= 0) send();
    else pendingDraft.current = setTimeout(send, wait);
  }, []);

  return {
    score,
    feedback,
    session: sessionRef.current,
    room,
    started,
    tactics,
    tacticsDraft,
    sendTacticsTurn,
    sendTacticsDraft,
    connected,
    joining,
    lobbyClosed,
    error,
    localPlayerId,
    join,
    rejoin: (ticket) => join(ticket.code, '', 'player', ticket),
    configure: (settings) => sessionRef.current?.configure(settings),
    setReady: (ready) => sessionRef.current?.setReady(ready),
    sendLobbyFeedback: (preset) => sessionRef.current?.sendLobbyFeedback(preset) ?? false,
    startMatch: () => sessionRef.current?.startMatch(),
    returnToLobby,
    setSpectator: (playerId, spectator) =>
      sessionRef.current?.setSpectator(playerId, spectator),
    addBot: (difficulty) => sessionRef.current?.addBot(difficulty),
    removeBot: (playerId) => sessionRef.current?.removeBot(playerId),
    kick: (playerId, lobbyRevision) => sessionRef.current?.kick(playerId, lobbyRevision),
    leave,
    clearError: () => setError(null),
    clearScore: () => setScore(null),
  };
}
