import { describe, expect, it } from 'vitest';
import { assertMatches, strictValidator } from '@neonfall/contract/testing';
import type { Definitions } from '@neonfall/contract/types';
import { applyTacticsTurn, createTacticsState, tacticsPublicView, type TacticsTurn } from '../engine/tactics';
import { Match, MatchReplayRecorder, coopMatchConfig, soloMatchConfig, teamWarMatchConfig, versusMatchConfig } from '../game';
import type { localMatchConfig } from '../game/MatchFactory';
import { DAILY_RULES_VERSION, isDailyScoreSubmission, dailyChallengeId, dailyWindow } from './dailyChallenge';
import { isAccountScoreSubmission, isScoreSubmission, scoreRulesVersionFor } from './leaderboard';
import { NETWORK_PROTOCOL_VERSION, type RoomState } from './protocol';
import { encodeTacticsView, parseTacticsMove, parseTacticsReplay } from './tactics';

type ContractName = keyof Definitions;

function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => item instanceof Uint8Array
    ? btoa(String.fromCharCode(...item)) : item)) as unknown;
}

function assertWire<N extends ContractName>(name: N, value: unknown): void {
  assertMatches(name, jsonRoundTrip(value));
}

function checkMatch(config: ReturnType<typeof localMatchConfig>): void {
  assertWire('MatchConfig', config);
  const match = new Match(config);
  let observedPower = false;
  for (let tick = 1; tick <= 240; tick++) {
    if (tick % 6 === 0) {
      for (const player of config.boards.flatMap((board) => board.players)) {
        match.enqueue(player.id, ['hardDrop']);
      }
    }
    const result = match.advance();
    assertWire('MatchSnapshot', result.snapshot);
    for (const boardEvents of result.events) {
      assertWire('BoardEvents', boardEvents);
    }
    observedPower ||= result.snapshot.boards.some((board) => board.charged.length > 0 ||
      board.pilots.some((pilot) => pilot.activePower !== null || pilot.holdPower !== null));
  }
  if (config.boards.some((board) => board.powers)) expect(observedPower).toBe(true);
}

describe('JSON contract conformance', () => {
  it('matches every canonical real-time match factory shape', () => {
    const seed = 314159;
    const configs = [
      soloMatchConfig({ gameMode: 'marathon', seed }),
      soloMatchConfig({ gameMode: 'cosmic', seed }),
      soloMatchConfig({ gameMode: 'architect', seed }),
      soloMatchConfig({ gameMode: 'chill', seed, chillLevel: 5 }),
      coopMatchConfig({ gameMode: 'marathon', seed, playerCount: 2 }),
      coopMatchConfig({ gameMode: 'marathon', seed, playerCount: 2, extended: true }),
      versusMatchConfig({ gameMode: 'marathon', seed, playerCount: 2 }),
      versusMatchConfig({ gameMode: 'marathon', seed: 4242, playerCount: 2, war: true, powers: true }),
      teamWarMatchConfig({ gameMode: 'marathon', seed, playerCount: 4 }),
    ];

    for (const config of configs) checkMatch(config);
  });

  it('serializes Cosmic warnings and Architect progress from live snapshots', () => {
    const cosmic = new Match(soloMatchConfig({ gameMode: 'cosmic', seed: 87 }));
    let cosmicResult = cosmic.advance();
    for (let tick = 2; tick <= 900; tick++) cosmicResult = cosmic.advance();
    expect(cosmicResult.snapshot.boards[0]?.cosmicWarning).not.toBeNull();
    assertWire('MatchSnapshot', cosmicResult.snapshot);
    for (const boardEvents of cosmicResult.events) assertWire('BoardEvents', boardEvents);

    const architect = new Match(soloMatchConfig({ gameMode: 'architect', seed: 88 }));
    const architectSnapshot = architect.advance().snapshot;
    expect(architectSnapshot.boards[0]?.architect).toBeDefined();
    assertWire('MatchSnapshot', architectSnapshot);
  });

  it('serializes finished outcomes and replay frames recorded from accepted inputs', () => {
    const expiringConfig = soloMatchConfig({ gameMode: 'marathon', seed: 91, maxDurationTicks: 90 });
    const expiring = new Match(expiringConfig);
    let finished = expiring.snapshot();
    for (let tick = 0; tick < 90 && !finished.finished; tick++) finished = expiring.advance().snapshot;
    expect(finished.finished).toBe(true);
    assertWire('MatchSnapshot', finished);

    const config = soloMatchConfig({ gameMode: 'marathon', seed: 92 });
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    for (let tick = 1; tick <= 60; tick++) {
      if (tick % 10 === 0) match.enqueue('p1', ['hardDrop']);
      const result = match.advance();
      assertWire('MatchSnapshot', result.snapshot);
      for (const boardEvents of result.events) assertWire('BoardEvents', boardEvents);
    }
    const replay = jsonRoundTrip(recorder.finish(60)) as { frames: unknown[] };
    expect(replay.frames.length).toBeGreaterThan(0);
    for (const frame of replay.frames) assertMatches('MatchReplayFrame', frame);
  });

  it('validates core WebSocket messages with representative v18 room payloads', () => {
    const room: RoomState = {
      matchMode: 'solo', gameMode: 'marathon', extended: false, powers: false,
      code: 'ABCDEF', visibility: 'public', name: 'Solar Arcade', players: [], started: false,
      phase: 'lobby', roundId: null, lobbyRevision: 0, maxPlayers: 6, maxSpectators: 5,
    };
    assertWire('RoomState', room);
    assertWire('ClientMessage', {
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Ada', role: 'player',
    });
    assertWire('ClientMessage', { type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    assertWire('ServerMessage', { type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION,
      serverProtocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      playerId: 'p1', resumeToken: 'resume-token', room });
    assertWire('ServerMessage', { type: 'room', room });
    assertWire('ServerMessage', {
      type: 'error', code: 'roomNotFound', message: 'That room no longer exists.',
    });
  });

  it('validates encoded Tactics views, parsed moves, played replays, and round state', () => {
    const tacticsConfig = {
      seed: 17, players: 2, piecesPerPlayer: 3, firstPlayer: 0,
      rotationMode: 'srs' as const, blockGeometry: 'planar' as const,
    };
    let state = createTacticsState(tacticsConfig);
    const turns: TacticsTurn[] = [];
    for (let turn = 0; turn < 2; turn++) {
      const move: TacticsTurn = { turn: state.turn, pick: 0, fromHold: false, path: [] };
      const result = applyTacticsTurn(state, move);
      if (!result.ok) throw new Error(`Fixture Tactics turn rejected: ${result.reason}`);
      turns.push(move);
      state = result.state;
    }
    const replay = { config: tacticsConfig, turns };
    const parsedReplay = parseTacticsReplay(jsonRoundTrip(replay));
    expect(parsedReplay).not.toBeNull();
    assertWire('TacticsReplay', replay);

    const view = encodeTacticsView(tacticsPublicView(createTacticsState(tacticsConfig)));
    assertWire('TacticsWireView', view);
    const move = parseTacticsMove({ turn: 2, pick: 0, fromHold: true, path: ['left', 'cw'], burn: true });
    expect(move).not.toBeNull();
    assertWire('TacticsMove', move);
    assertWire('TacticsRoundState', {
      matchId: 'tactics-contract-match', view,
      seats: [
        { playerId: 'p1', name: 'Ada', connected: true, substitute: false },
        { playerId: 'p2', name: 'Lin', connected: true, substitute: false },
      ],
      remainingMs: 60_000,
      replay,
    });
  });

  it('keeps score validators and strict JSON schemas aligned on valid and malformed submissions', () => {
    const score = {
      rulesVersion: scoreRulesVersionFor('marathon', 'solo'), playerId: 'device-player', name: 'Ada',
      gameMode: 'marathon', seed: 42, softDropMultiplier: 20,
      claim: { score: 100, lines: 1, elapsedTicks: 60 },
      frames: [{ tick: 5, playerId: 'p1', actions: ['hardDrop'] }], totalTicks: 60,
    };
    expect(isScoreSubmission(score)).toBe(true);
    assertWire('ScoreSubmission', score);
    const { playerId: _playerId, name: _name, ...accountScore } = score;
    expect(isAccountScoreSubmission(accountScore)).toBe(true);
    assertWire('AccountScoreSubmission', accountScore);

    const window = dailyWindow(Date.parse('2026-09-25T12:00:00Z'));
    const daily = {
      rulesVersion: DAILY_RULES_VERSION, challengeId: dailyChallengeId(window.date, 'marathon'),
      softDropMultiplier: 20, claim: score.claim, frames: score.frames, totalTicks: 60,
    };
    expect(isDailyScoreSubmission(daily)).toBe(true);
    assertWire('DailyScoreSubmission', daily);

    const invalidSeed = { ...score, seed: 2_147_483_648 };
    expect(isScoreSubmission(invalidSeed)).toBe(false);
    expect(strictValidator('ScoreSubmission')(jsonRoundTrip(invalidSeed))).toBe(false);
    const invalidMode = { ...score, gameMode: 'unknown' };
    expect(isScoreSubmission(invalidMode)).toBe(false);
    expect(strictValidator('ScoreSubmission')(jsonRoundTrip(invalidMode))).toBe(false);
  });
});
