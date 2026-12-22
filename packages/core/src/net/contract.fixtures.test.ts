import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as runtimeValidators from '@neonfall/contract/validators';
import { strictValidator } from '@neonfall/contract/testing';
import type { Definitions } from '@neonfall/contract/types';
import { applyTacticsTurn, createTacticsState, tacticsPublicView, type TacticsTurn } from '../engine/tactics';
import { Match, soloMatchConfig } from '../game';
import { DAILY_RULES_VERSION, dailyChallengeId, dailyWindow } from './dailyChallenge';
import { scoreRulesVersionFor } from './leaderboard';
import { NETWORK_PROTOCOL_VERSION, type RoomState } from './protocol';
import { encodeTacticsView } from './tactics';
import { findCompatibilityBaseline } from '../../../contract/scripts/compat.mjs';

interface WireFixture {
  direction: 'inbound' | 'outbound';
  definition: keyof Definitions;
  value: unknown;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../');
const contractRoot = join(repoRoot, 'packages/contract');

function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => item instanceof Uint8Array
    ? btoa(String.fromCharCode(...item)) : item)) as unknown;
}

function createFixtures(): Record<string, WireFixture> {
  const room: RoomState = {
    matchMode: 'solo', gameMode: 'marathon', extended: false, powers: false,
    code: 'ABCDEF', visibility: 'public', name: 'Solar Arcade', players: [], started: false,
    phase: 'lobby', roundId: null, lobbyRevision: 0, maxPlayers: 6, maxSpectators: 5,
  };
  const match = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 314159 }));
  const matchResult = match.advance();

  const tacticsConfig = {
    seed: 17, players: 2, piecesPerPlayer: 3, firstPlayer: 0,
    rotationMode: 'srs' as const, blockGeometry: 'planar' as const,
  };
  let tacticsState = createTacticsState(tacticsConfig);
  const turns: TacticsTurn[] = [];
  for (let turnIndex = 0; turnIndex < 2; turnIndex++) {
    const turn: TacticsTurn = { turn: tacticsState.turn, pick: 0, fromHold: false, path: [] };
    const result = applyTacticsTurn(tacticsState, turn);
    if (!result.ok) throw new Error(`Fixture Tactics turn rejected: ${result.reason}`);
    turns.push(turn);
    tacticsState = result.state;
  }
  const tacticsReplay = { config: tacticsConfig, turns };
  const tacticsView = encodeTacticsView(tacticsPublicView(createTacticsState(tacticsConfig)));
  const daily = dailyWindow(Date.parse('2026-09-25T12:00:00Z'));
  const claim = { score: 100, lines: 1, elapsedTicks: 60 };
  const frames = [{ tick: 5, playerId: 'p1', actions: ['hardDrop'] }];
  const score = {
    rulesVersion: scoreRulesVersionFor('marathon', 'solo'), playerId: 'device-player', name: 'Ada',
    gameMode: 'marathon', seed: 42, softDropMultiplier: 20, claim, frames, totalTicks: 60,
  };
  const dailyScore = {
    rulesVersion: DAILY_RULES_VERSION, challengeId: dailyChallengeId(daily.date, 'marathon'),
    softDropMultiplier: 20, claim, frames, totalTicks: 60,
  };
  const tacticsRoundState = {
    matchId: 'tactics-contract-match', view: tacticsView,
    seats: [
      { playerId: 'p1', name: 'Ada', connected: true, substitute: false },
      { playerId: 'p2', name: 'Lin', connected: true, substitute: false },
    ],
    remainingMs: 60_000,
    replay: tacticsReplay,
  };

  return {
    'client-join': { direction: 'inbound', definition: 'ClientMessage', value: {
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Ada', role: 'player',
    } },
    'client-ready': { direction: 'inbound', definition: 'ClientMessage', value: {
      type: 'ready', ready: true, lobbyRevision: room.lobbyRevision,
    } },
    'client-tactics-turn': { direction: 'inbound', definition: 'ClientMessage', value: {
      type: 'tacticsTurn', matchId: 'tactics-contract-match', move: turns[0],
    } },
    'http-auth-attempt': { direction: 'inbound', definition: 'AuthAttempt', value: { attemptId: 'attempt-contract-1' } },
    'http-score-submission': { direction: 'inbound', definition: 'ScoreSubmission', value: score },
    'http-account-score-submission': { direction: 'inbound', definition: 'AccountScoreSubmission', value: (() => {
      const { playerId: _playerId, name: _name, ...value } = score;
      return value;
    })() },
    'http-daily-score-submission': { direction: 'inbound', definition: 'DailyScoreSubmission', value: dailyScore },
    'server-joined': { direction: 'outbound', definition: 'ServerMessage', value: {
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, playerId: 'p1', resumeToken: 'resume-token', room,
    } },
    'server-snapshot': { direction: 'outbound', definition: 'ServerSnapshot', value: {
      type: 'snapshot', snapshot: matchResult.snapshot, events: matchResult.events,
    } },
    'server-tactics-state': { direction: 'outbound', definition: 'ServerMessage', value: {
      type: 'tacticsState', state: tacticsRoundState,
    } },
    'http-health-response': { direction: 'outbound', definition: 'HealthStatus', value: {
      ok: true, shard: 0, version: 'contract-fixture', accepting: true, rooms: 0,
      protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
    } },
    'http-score-response': { direction: 'outbound', definition: 'SubmitResult', value: {
      accepted: true, rank: 1,
    } },
    'http-error-response': { direction: 'outbound', definition: 'HttpError', value: { error: 'unavailable' } },
  };
}

describe('released wire fixtures', () => {
  it('captures or replays representative deterministic payloads', () => {
    const fixtures = createFixtures();
    const capture = process.env.NEONFALL_CONTRACT_SNAPSHOT === '1';
    const baseline = findCompatibilityBaseline(repoRoot);
    if (!baseline) throw new Error('No released contract baseline exists');
    const fixtureDir = capture
      ? join(contractRoot, 'released', String(NETWORK_PROTOCOL_VERSION), 'fixtures')
      : join(baseline.dir, 'fixtures');

    if (capture) {
      mkdirSync(fixtureDir, { recursive: true });
      for (const [name, fixture] of Object.entries(fixtures)) {
        writeFileSync(join(fixtureDir, `${name}.json`), `${JSON.stringify(jsonRoundTrip(fixture))}\n`);
      }
    }

    const files = readdirSync(fixtureDir).filter((name) => name.endsWith('.json')).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const fixture = JSON.parse(readFileSync(join(fixtureDir, file), 'utf8')) as WireFixture;
      if (fixture.direction === 'inbound') {
        const validatorName = `validate${fixture.definition}` as keyof typeof runtimeValidators;
        const validator = runtimeValidators[validatorName] as ((value: unknown) => boolean) | undefined;
        if (!validator) throw new Error(`Missing current runtime validator for ${fixture.definition}`);
        const value = jsonRoundTrip(fixture.value) as Record<string, unknown>;
        // Daily submissions from an older rules version are refused on purpose (compat-allow.yaml).
        if (fixture.definition === 'DailyScoreSubmission' && value.rulesVersion !== DAILY_RULES_VERSION) {
          expect(validator(value), `${file} should be refused under Daily rules ${DAILY_RULES_VERSION}`).toBe(false);
          expect(validator({ ...value, rulesVersion: DAILY_RULES_VERSION }), `${file} differs only by rules version`).toBe(true);
          continue;
        }
        expect(validator(value), `${file} should pass the current inbound validator`).toBe(true);
      } else {
        const validate = strictValidator(fixture.definition);
        const valid = validate(jsonRoundTrip(fixture.value));
        expect(valid,
          `${file} should pass the strict outbound validator: ${JSON.stringify(validate.errors)}`).toBe(true);
      }
    }
  });
});