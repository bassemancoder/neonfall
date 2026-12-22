import { describe, expect, it } from 'vitest';
import type { InputAction } from '../engine/actions';
import { coopMatchConfig, localMatchConfig, soloMatchConfig, teamWarMatchConfig, versusMatchConfig } from '../game';
import { PUBLIC_REPLAY_VERSION, isLeaderboardReplay, isLeaderboardReplayRecording, leaderboardMatchReplay, publicReplayVersionFor, type LeaderboardReplayRecording } from './publicReplay';
import { CONTROL_TYPES } from './controls';
import { BLOCK_GEOMETRIES } from '../engine/types';
import {
  compareEntries,
  MAX_SCORES_PER_PLAYER,
  MAX_ORDINARY_SCORES_PER_PLAYER,
  RULES_REVISIONS,
  rulesRevision,
  SCORE_RULES_VERSION,
  scoreRulesVersionFor,
  submissionScope,
  scoreSlotKey,
  sameScoreSlot,
  improvesOn,
  isEligible,
  isRankedGameModeId,
  RANKED_GAME_MODE_IDS,
  isAccountScoreSubmission,
  isLeaderboardScope,
  isScoreSubmission,
  isSubmitResult,
  isRetryableScoreCode,
  leaderboardId,
  leaderboardMatchMode,
  leaderboardSupportsMode,
  LEADERBOARD_SCOPES,
  maxTicksFor,
  qualifies,
  rankEntries,
  scoreScopeFor,
  scoreFailureCode,
  scoreRetryDelay,
  type ScoreEntry,
  type SoloScoreSubmission,
} from './leaderboard';

function entry(overrides: Partial<ScoreEntry> = {}): ScoreEntry {
  return {
    playerId: 'player-1',
    playerCount: 1,
    name: 'Ada',
    country: 'FR',
    score: 1000,
    lines: 40,
    level: 3,
    elapsedTicks: 6000,
    piecesPlaced: 100,
    createdAt: 1_000,
    ...overrides,
  };
}

function submission(overrides: Partial<SoloScoreSubmission> = {}): SoloScoreSubmission {
  return {
    rulesVersion: scoreRulesVersionFor(overrides.gameMode ?? 'marathon', 'solo'),
    blockGeometry: 'planar',
    playerId: 'player-1',
    name: 'Ada',
    gameMode: 'marathon',
    seed: 42,
    softDropMultiplier: 20,
    claim: { score: 1000, lines: 40, elapsedTicks: 6000 },
    frames: [{ tick: 5, playerId: 'p1', actions: ['hardDrop'] }],
    totalTicks: 600,
    ...overrides,
  };
}

describe('ranking a leaderboard', () => {
  const MATCH_SHAPES = {
    solo: {},
    coopStandard: { matchMode: 'coop', playerCount: 2, playerOrder: [1, 0], extended: false },
    coopWide: { matchMode: 'coop', playerCount: 2, playerOrder: [1, 0], extended: true },
    versus: { matchMode: 'versus', playerCount: 2, playerOrder: [1, 0] },
    war: { matchMode: 'versusWar', playerCount: 2, playerOrder: [1, 0], powers: false },
    powers: { matchMode: 'versusWar', playerCount: 2, playerOrder: [1, 0], powers: true },
    teamWar: { matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] },
  } as const;

  // Edit deliberately when bumping RULES_REVISIONS: [upload rules, public replay] per board.
  const EXPECTED_BOARD_VERSIONS: Record<string, readonly [number, number]> = {
    'marathon:solo': [2, 2], 'marathon:coopStandard': [2, 2], 'marathon:coopWide': [2, 2], 'marathon:versus': [2, 2],
    'marathon:war': [2, 2], 'marathon:powers': [2, 2], 'marathon:teamWar': [2, 2],
    'sprint:solo': [2, 2], 'sprint:coopStandard': [2, 2], 'sprint:coopWide': [2, 2], 'sprint:versus': [2, 2],
    'sprint:war': [2, 2], 'sprint:powers': [2, 2],
    'ultra:solo': [2, 2], 'ultra:coopStandard': [2, 2], 'ultra:coopWide': [2, 2], 'ultra:versus': [2, 2],
    'ultra:war': [2, 2], 'ultra:powers': [2, 2],
    'blitz:solo': [2, 2], 'blitz:coopStandard': [2, 2], 'blitz:coopWide': [2, 2], 'blitz:versus': [2, 2],
    'blitz:war': [2, 2], 'blitz:powers': [2, 2],
    'cosmic:solo': [3, 3], 'cosmic:coopStandard': [3, 3], 'cosmic:coopWide': [3, 3], 'cosmic:versus': [3, 3],
    'cosmic:war': [3, 3], 'cosmic:powers': [3, 3], 'cosmic:teamWar': [3, 3],
    'architect:solo': [2, 2], 'architect:coopStandard': [2, 2], 'architect:coopWide': [2, 2], 'architect:versus': [2, 2],
    'architect:war': [2, 2], 'architect:powers': [2, 2], 'architect:teamWar': [2, 2],
  };

  it('pins every board to its reviewed upload and replay version', () => {
    const actual: Record<string, readonly [number, number]> = {};
    for (const gameMode of RANKED_GAME_MODE_IDS) for (const scope of LEADERBOARD_SCOPES) {
      if (leaderboardSupportsMode(scope, gameMode)) {
        actual[`${gameMode}:${scope}`] = [scoreRulesVersionFor(gameMode, scope), publicReplayVersionFor(gameMode, scope)];
      }
    }
    expect(actual).toEqual(EXPECTED_BOARD_VERSIONS);
    expect(Object.values(RULES_REVISIONS).flatMap((level) => Object.values(level)).every((value) =>
      Number.isSafeInteger(value) && value > 0)).toBe(true);
  });

  it('adds mode, match type and single-board revisions together', () => {
    const revisions = { modes: { cosmic: 1 }, scopes: { coopWide: 2 }, boards: { 'cosmic:coopWide': 4, 'marathon:solo': 8 } } as const;
    expect(rulesRevision('cosmic', 'coopWide', revisions)).toBe(7);
    expect(rulesRevision('cosmic', 'solo', revisions)).toBe(1);
    expect(rulesRevision('marathon', 'coopWide', revisions)).toBe(2);
    expect(rulesRevision('marathon', 'solo', revisions)).toBe(8);
    expect(rulesRevision('sprint', 'versus', revisions)).toBe(0);
    expect(rulesRevision('sprint', 'versus', { modes: {}, scopes: {}, boards: {} })).toBe(0);
  });

  it('derives the same board from submission fields as from the rebuilt match', () => {
    for (const [scope, shape] of Object.entries(MATCH_SHAPES)) {
      expect(submissionScope(shape)).toBe(scope);
      const matchMode = leaderboardMatchMode(scope as keyof typeof MATCH_SHAPES);
      const config = localMatchConfig({ gameMode: 'cosmic', seed: 1, matchMode,
        playerCount: 'playerCount' in shape ? shape.playerCount : 1,
        ...('playerOrder' in shape ? { playerOrder: [...shape.playerOrder] } : {}),
        ...('extended' in shape ? { extended: shape.extended } : {}),
        ...('powers' in shape ? { powers: shape.powers } : {}) });
      expect(scoreScopeFor(config)).toBe(scope);
    }
    expect(submissionScope({ matchMode: 'solo' })).toBe('solo');
  });

  it('refuses a bumped board\'s older uploads and replays while leaving other boards alone', () => {
    for (const [scope, shape] of Object.entries(MATCH_SHAPES) as [keyof typeof MATCH_SHAPES, (typeof MATCH_SHAPES)[keyof typeof MATCH_SHAPES]][]) {
      for (const gameMode of RANKED_GAME_MODE_IDS) {
        if (!leaderboardSupportsMode(scope, gameMode)) continue;
        const current = scoreRulesVersionFor(gameMode, scope);
        const payload = { ...submission({ gameMode }), ...shape, rulesVersion: current };
        const { playerId: _playerId, name: _name, ...account } = payload;
        expect(isScoreSubmission(payload)).toBe(true);
        expect(isAccountScoreSubmission(account)).toBe(true);
        expect(isScoreSubmission({ ...payload, rulesVersion: current + 1 })).toBe(false);
        expect(isScoreSubmission({ ...payload, rulesVersion: current - 1 })).toBe(false);
        expect(isAccountScoreSubmission({ ...account, rulesVersion: current - 1 })).toBe(false);
        const players = Array.from({ length: 'playerCount' in shape ? shape.playerCount : 1 }, () => ({ rotationMode: 'srs', softDropMultiplier: 20 }));
        const recording = { version: publicReplayVersionFor(gameMode, scope), gameMode, scope, seed: 42, extended: scope === 'coopWide',
          players, playerOrder: 'playerOrder' in shape ? [...shape.playerOrder] : [0], frames: [], totalTicks: 1 };
        expect(isLeaderboardReplayRecording(recording)).toBe(true);
        expect(isLeaderboardReplayRecording({ ...recording, version: recording.version - 1 })).toBe(false);
        const olderUpload = { ...payload, rulesVersion: SCORE_RULES_VERSION };
        const olderReplay = { ...recording, version: PUBLIC_REPLAY_VERSION };
        const unchanged = rulesRevision(gameMode, scope) === 0;
        expect(isScoreSubmission(olderUpload)).toBe(unchanged);
        expect(isLeaderboardReplayRecording(olderReplay)).toBe(unchanged);
      }
    }
  });
  it('requires the current simulation rules marker on every ordinary upload shape', () => {
    const base = submission();
    const matches = [
      {}, { matchMode: 'solo' },
      { matchMode: 'coop', playerCount: 2, playerOrder: [1, 0], extended: false },
      { matchMode: 'versus', playerCount: 2, playerOrder: [1, 0] },
      { matchMode: 'versusWar', playerCount: 2, playerOrder: [1, 0], powers: true },
      { matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] },
    ];
    for (const match of matches) {
      const rulesVersion = scoreRulesVersionFor('marathon', submissionScope(match)!);
      const payload = { ...base, ...match, rulesVersion };
      const { playerId: _playerId, name: _name, ...account } = payload;
      expect(isScoreSubmission(payload)).toBe(true);
      expect(isAccountScoreSubmission(account)).toBe(true);
      for (const rulesVersion of [undefined, -1, payload.rulesVersion - 1, payload.rulesVersion + 1, '2', null, {}, [], true, 2.5]) {
        expect(isScoreSubmission({ ...payload, rulesVersion })).toBe(false);
        expect(isAccountScoreSubmission({ ...account, rulesVersion })).toBe(false);
      }
      for (const extra of [{ clearDelayTicks: 0 }, { clearDelayTicks: 18 }, { rules: { clearDelayTicks: 0 } }]) {
        expect(isScoreSubmission({ ...payload, ...extra })).toBe(false);
        expect(isAccountScoreSubmission({ ...account, ...extra })).toBe(false);
      }
    }
  });

  it('admits bounded Architect scores and current public replays without caller-selected blueprint rules', () => {
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    expect(scoreScopeFor(config)).toBe('solo');
    expect(isRankedGameModeId('architect')).toBe(true);
    expect(isEligible('architect', entry())).toBe(true);
    expect(isEligible('architect', entry({ score: 0 }))).toBe(false);
    expect(qualifies('architect', entry(), null)).toBe(true);
    expect(maxTicksFor('architect')).toBe(maxTicksFor('marathon'));
    for (const scope of LEADERBOARD_SCOPES) {
      expect(leaderboardSupportsMode(scope, 'architect')).toBe(true);
      expect(leaderboardId('architect', scope)).toBe(`architect:${scope}`);
    }
    const payload = { ...submission(), gameMode: 'architect' };
    const { playerId: _playerId, name: _name, ...account } = payload;
    expect(isScoreSubmission(payload)).toBe(true);
    expect(isAccountScoreSubmission(account)).toBe(true);
    expect(isScoreSubmission({ ...payload, totalTicks: 216_000 })).toBe(true);
    expect(isScoreSubmission({ ...payload, totalTicks: 216_001 })).toBe(false);
    const recording = {
      version: PUBLIC_REPLAY_VERSION, gameMode: 'architect', scope: 'solo', seed: 7, extended: false,
      players: [{ rotationMode: 'srs', softDropMultiplier: 20 }], playerOrder: [0],
      totalTicks: 6000, frames: [],
    };
    expect(isLeaderboardReplayRecording(recording)).toBe(true);
    const replayId = '00000000-0000-4000-8000-000000000001';
    const { playerId: _owner, ...score } = entry();
    expect(isLeaderboardReplay({
      ...recording, replayId, entry: {
        ...score, rank: 1, isMine: false, controlType: 'unknown', blockGeometry: 'planar', source: 'local', replayId,
      },
    })).toBe(true);
    for (const field of ['architect', 'blueprints', 'objectiveSeed', 'completedCount', 'baseReward',
      'chillLevel', 'challengeId', 'dailyChallengeId', 'maxDurationTicks', 'source', 'scoringPlayerId',
      'rules', 'clearDelayTicks']) {
      expect(isScoreSubmission({ ...payload, [field]: 1 })).toBe(false);
      expect(isAccountScoreSubmission({ ...account, [field]: 1 })).toBe(false);
      const recordingWithExtra = { ...recording, [field]: 1 };
      expect(isLeaderboardReplayRecording(recordingWithExtra)).toBe(true);
      expect(recordingWithExtra).not.toHaveProperty(field);
    }
    for (const gameMode of ['unknown', '', 'Architect']) {
      expect(isRankedGameModeId(gameMode)).toBe(false);
      expect(isScoreSubmission({ ...payload, gameMode })).toBe(false);
      expect(isLeaderboardReplayRecording({ ...recording, gameMode })).toBe(false);
    }
    for (const override of [{ chillLevel: 1 }, { dailyChallengeId: 'daily:2026-09-20:architect' }, { maxDurationTicks: 600 }]) {
      expect(scoreScopeFor({ ...config, ...override })).toBeNull();
    }
  });

  it('retains separate geometry and input slots while preserving planar IDs', () => {
    expect(CONTROL_TYPES).toHaveLength(MAX_SCORES_PER_PLAYER);
    expect(MAX_SCORES_PER_PLAYER).toBe(4);
    const slots = CONTROL_TYPES.flatMap((controlType) => BLOCK_GEOMETRIES.map((blockGeometry) => ({
      playerId: 'acct:owner', controlType, blockGeometry,
    })));
    expect(slots).toHaveLength(MAX_ORDINARY_SCORES_PER_PLAYER);
    expect(new Set(slots.map(scoreSlotKey)).size).toBe(8);
    expect(scoreSlotKey({ playerId: 'acct:owner', controlType: 'keyboard' }))
      .toBe('acct:owner:keyboard');
    expect(scoreSlotKey({ playerId: 'acct:owner', controlType: 'keyboard', blockGeometry: 'planar' }))
      .toBe('acct:owner:keyboard');
    expect(scoreSlotKey({ playerId: 'acct:owner', controlType: 'keyboard', blockGeometry: 'projected3d' }))
      .toBe('acct:owner:keyboard:projected3d');
    expect(sameScoreSlot(slots[0], { ...slots[0] })).toBe(true);
    expect(sameScoreSlot(slots[0], slots[1])).toBe(false);
    expect(sameScoreSlot(slots[0], { ...slots[0], playerId: 'acct:another' })).toBe(false);
    expect(scoreRulesVersionFor('marathon', 'solo', 'projected3d'))
      .toBeGreaterThan(scoreRulesVersionFor('marathon', 'solo', 'planar'));
    expect(publicReplayVersionFor('marathon', 'solo', 'projected3d'))
      .toBeGreaterThan(publicReplayVersionFor('marathon', 'solo', 'planar'));
    // Projected rules revision 1: depth transitions center on occupied cells.
    expect(scoreRulesVersionFor('marathon', 'solo', 'projected3d')).toBe(1003);
    expect(publicReplayVersionFor('marathon', 'solo', 'projected3d')).toBe(1003);
    expect(scoreRulesVersionFor('cosmic', 'solo', 'projected3d')).toBe(1004);
  });

  it('validates current public recordings without exposing private fields or accepting old formats', () => {
    for (const gameMode of RANKED_GAME_MODE_IDS) for (const scope of ['solo', 'coopStandard', 'coopWide', 'versus'] as const) {
      const recording: LeaderboardReplayRecording = {
        version: publicReplayVersionFor(gameMode, scope), gameMode, scope, blockGeometry: 'planar', seed: 42,
        extended: scope === 'coopWide',
        players: scope === 'solo' ? [{ rotationMode: 'srs', softDropMultiplier: 20 }] : [
          { rotationMode: 'srs', softDropMultiplier: 20 }, { rotationMode: 'stable', softDropMultiplier: 40 },
        ],
        playerOrder: scope === 'solo' ? [0] : [1, 0], totalTicks: 600,
        frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop'] }],
      };
      expect(isLeaderboardReplayRecording(recording)).toBe(true);
      const replay = leaderboardMatchReplay(recording);
      expect(replay.config.matchMode).toBe(leaderboardMatchMode(scope));
      expect(replay.config.boards.flatMap((board) => board.players).map((player) => player.seat)).toEqual(recording.playerOrder);
      for (const player of replay.config.boards.flatMap((board) => board.players)) {
        expect(player.local).toBe(false);
        expect(player.config).toEqual(recording.players[player.seat]);
      }
      for (const field of ['ownerId', 'matchId', 'replayHash', 'name', 'chillLevel']) {
        const withExtra = { ...recording, [field]: 'private' };
        expect(isLeaderboardReplayRecording(withExtra)).toBe(true);
        expect(withExtra).not.toHaveProperty(field);
      }
      expect(isLeaderboardReplayRecording({ ...recording, frames: [{ ...recording.frames[0], playerId: 'private' }] })).toBe(false);
      expect(isLeaderboardReplayRecording({ ...recording, frames: [{ ...recording.frames[0], actions: ['hardDrop', 'hardDrop'] }] })).toBe(false);
      expect(isLeaderboardReplayRecording({ ...recording, version: recording.version + 1 })).toBe(false);
      expect(isLeaderboardReplayRecording({ ...recording, version: recording.version - 1 || 2 })).toBe(false);
      expect(isLeaderboardReplayRecording({ ...recording, version: 0 })).toBe(false);
      expect(() => leaderboardMatchReplay({ ...recording, version: recording.version + 1 } as never)).toThrow('Unsupported leaderboard replay');
      expect(isLeaderboardReplayRecording({ ...recording, scope: 'coop' })).toBe(false);
      expect(isLeaderboardReplayRecording({ ...recording, scope: 'onlineVersus' })).toBe(false);
      const replayId = '4d8c6510-5973-4b39-83a4-940528bc13c7';
      const { playerId: _playerId, ...score } = entry({ playerCount: recording.players.length, elapsedTicks: 600 });
      const publicReplay = { ...recording, replayId, entry: {
        ...score, source: 'local', controlType: 'unknown', blockGeometry: 'planar', rank: 1, isMine: false, replayId,
      } };
      expect(isLeaderboardReplay(publicReplay)).toBe(true);
      for (const controlType of [undefined, null, 'joystick']) {
        expect(isLeaderboardReplay({ ...publicReplay, entry: { ...publicReplay.entry, controlType } })).toBe(false);
      }
      for (const source of ['local', 'online']) {
        expect(isLeaderboardReplay({ ...publicReplay, entry: { ...publicReplay.entry, source } })).toBe(true);
      }
      for (const source of [undefined, 'offline', 'unknown', null, 0, {}]) {
        expect(isLeaderboardReplay({ ...publicReplay, entry: { ...publicReplay.entry, source } })).toBe(false);
      }
      const downloaded: unknown = JSON.parse(JSON.stringify(publicReplay));
      if (!isLeaderboardReplay(downloaded)) throw new Error('Expected a validated public recording');
      expect(leaderboardMatchReplay(downloaded)).toEqual(replay);
      const withPrivateEntryField = { ...publicReplay, entry: { ...publicReplay.entry, playerId: 'private' } };
      expect(isLeaderboardReplay(withPrivateEntryField)).toBe(true);
      expect(withPrivateEntryField.entry).not.toHaveProperty('playerId');
      expect(isLeaderboardReplay({ ...publicReplay, entry: { ...publicReplay.entry, rank: 2 } })).toBe(false);
      expect(isLeaderboardReplay({ ...publicReplay, entry: { ...publicReplay.entry, createdAt: Number.MAX_SAFE_INTEGER } })).toBe(false);
    }
  });

  it('never admits Chill or its options into ordinary leaderboard contracts', () => {
    expect(RANKED_GAME_MODE_IDS).toEqual(['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect']);
    expect(isRankedGameModeId('chill')).toBe(false);
    expect(isEligible('chill', entry())).toBe(false);
    expect(qualifies('chill', entry(), null)).toBe(false);
    expect(maxTicksFor('chill')).toBe(0);
    expect(() => leaderboardId('chill', 'solo')).toThrow();
    for (const matchMode of ['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const) {
      const config = localMatchConfig({ gameMode: 'chill', chillLevel: 20, seed: 1, matchMode,
        playerCount: matchMode === 'solo' ? 1 : 4, extended: true, powers: true });
      expect(scoreScopeFor(config)).toBeNull();
    }
    const { playerId: _playerId, name: _name, ...account } = submission();
    for (const payload of [submission(), account]) {
      expect(isScoreSubmission({ ...payload, gameMode: 'chill' })).toBe(false);
      expect(isAccountScoreSubmission({ ...payload, gameMode: 'chill' })).toBe(false);
      expect(isScoreSubmission({ ...payload, chillLevel: 5 })).toBe(false);
      expect(isAccountScoreSubmission({ ...payload, chillLevel: 5 })).toBe(false);
    }
    expect(scoreScopeFor({ ...soloMatchConfig({ gameMode: 'marathon', seed: 1 }), chillLevel: 1 })).toBeNull();
  });

  it.each(['marathon', 'cosmic', 'architect'] as const)('accepts only all-human four-player %s Team War without caller-selected ownership', (gameMode) => {
    const config = teamWarMatchConfig({ gameMode, seed: 7, playerCount: 4 });
    expect(scoreScopeFor(config)).toBe('teamWar');
    const payload = { ...submission({ gameMode }), matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] };
    expect(isScoreSubmission(payload)).toBe(true);
    for (const patch of [{ gameMode: 'sprint' }, { gameMode: 'ultra' }, { gameMode: 'blitz' }, { powers: true },
      { extended: true }, { playerCount: 3, playerOrder: [0, 1, 2] }, { scoringPlayerId: 'p3' }, { scoringSeat: 2 }]) {
      expect(isScoreSubmission({ ...payload, ...patch })).toBe(false);
    }
    for (const gameMode of ['sprint', 'ultra', 'blitz'] as const) {
      expect(scoreScopeFor({ ...config, gameMode })).toBeNull();
      expect(() => leaderboardId(gameMode, 'teamWar')).toThrow();
    }
  });

  it('separates every supported competitive category and reconstructs current recordings', () => {
    const partitions: string[] = [];
    for (const scope of LEADERBOARD_SCOPES) for (const gameMode of RANKED_GAME_MODE_IDS) {
      if (!leaderboardSupportsMode(scope, gameMode)) continue;
      partitions.push(leaderboardId(gameMode, scope));
      const playerCount = scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 2;
      const recording: LeaderboardReplayRecording = {
        version: publicReplayVersionFor(gameMode, scope), gameMode, scope, blockGeometry: 'planar', seed: 42,
        extended: scope === 'coopWide', playerOrder: playerCount === 1 ? [0] : playerCount === 4 ? [2, 3, 0, 1] : [1, 0],
        players: Array.from({ length: playerCount }, () => ({ rotationMode: 'srs', softDropMultiplier: 20 })),
        totalTicks: 120, frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop'] }] };
      expect(isLeaderboardReplayRecording(recording)).toBe(true);
      const { config } = leaderboardMatchReplay(recording);
      expect(config.matchMode).toBe(leaderboardMatchMode(scope));
      expect(scoreScopeFor(config)).toBe(scope);
      expect(config.boards.flatMap((board) => board.players.map((player) => player.seat))).toEqual(recording.playerOrder);
      expect(config.boards.every((board) => !!board.powers === (scope === 'powers'))).toBe(true);
      expect(isLeaderboardReplayRecording({ ...recording, extended: !recording.extended })).toBe(false);
      config.boards[0].players[0].bot = { kind: 'heuristic', difficulty: 'normal' };
      expect(scoreScopeFor(config)).toBeNull();
    }
    expect(partitions).toHaveLength(39);
    expect(new Set(partitions).size).toBe(39);
    expect(partitions.filter((partition) => partition.startsWith('cosmic:'))).toHaveLength(7);
    expect(partitions.filter((partition) => partition.startsWith('architect:'))).toHaveLength(7);
    expect(partitions).not.toContain('marathon:coop');
    expect(partitions.some((partition) => partition.endsWith(':onlineVersus'))).toBe(false);
  });

  it('accepts replay data without allowing an account upload to choose identity or name', () => {
    const { playerId: _playerId, name: _name, ...replay } = submission();
    expect(isAccountScoreSubmission(replay)).toBe(true);
    const withExtra = { ...replay, harmlessExtension: 'ignored' };
    expect(isAccountScoreSubmission(withExtra)).toBe(true);
    expect(withExtra).not.toHaveProperty('harmlessExtension');
    for (const field of ['playerId', 'ownerId', 'accountId', 'name', 'leaderboardName']) {
      expect(isAccountScoreSubmission({ ...replay, [field]: 'chosen' })).toBe(false);
    }
    expect(isAccountScoreSubmission({ ...replay, totalTicks: -1 })).toBe(false);
    for (const field of ['challengeId', 'dailyChallengeId', 'maxDurationTicks']) {
      expect(isAccountScoreSubmission({ ...replay, [field]: 1 })).toBe(false);
    }
  });

  it('accepts bounded Cosmic scores and replays without caller-selected hazards', () => {
    expect(isRankedGameModeId('cosmic')).toBe(true);
    expect(maxTicksFor('cosmic')).toBe(216000);
    expect(scoreScopeFor(soloMatchConfig({ gameMode: 'cosmic', seed: 7 }))).toBe('solo');
    expect(isScoreSubmission(submission({ gameMode: 'cosmic', totalTicks: 216000 }))).toBe(true);
    expect(isScoreSubmission(submission({ gameMode: 'cosmic', totalTicks: 216001 }))).toBe(false);
    const { playerId: _playerId, name: _name, ...account } = submission();
    const { playerId: _cosmicPlayerId, name: _cosmicName, ...cosmicAccount } = submission({ gameMode: 'cosmic' });
    expect(isAccountScoreSubmission(account)).toBe(true);
    expect(isAccountScoreSubmission(cosmicAccount)).toBe(true);
    const recording = { version: PUBLIC_REPLAY_VERSION, gameMode: 'marathon', scope: 'solo', seed: 7, extended: false,
      players: [{ rotationMode: 'srs', softDropMultiplier: 20 }], playerOrder: [0], frames: [], totalTicks: 1 };
    expect(isLeaderboardReplayRecording(recording)).toBe(true);
    expect(isLeaderboardReplayRecording({ ...recording, gameMode: 'cosmic', version: publicReplayVersionFor('cosmic', 'solo') })).toBe(true);
    for (const scope of LEADERBOARD_SCOPES) {
      expect(leaderboardSupportsMode(scope, 'cosmic')).toBe(true);
      expect(leaderboardId('cosmic', scope)).toBe(`cosmic:${scope}`);
    }
    for (const field of ['cosmic', 'cosmicWarning', 'hazardSeed', 'hazardInterval']) {
      expect(isScoreSubmission({ ...submission(), [field]: 1 })).toBe(false);
      expect(isAccountScoreSubmission({ ...cosmicAccount, [field]: 1 })).toBe(false);
    }
  });

  it('rejects caller-selected local or online source metadata', () => {
    const payload = submission();
    const { playerId: _playerId, name: _name, ...account } = payload;
    for (const source of ['local', 'online', 'unknown', null]) {
      expect(isScoreSubmission({ ...payload, source })).toBe(false);
      expect(isAccountScoreSubmission({ ...account, source })).toBe(false);
    }
  });

  it('accepts optional control attribution without guessing for legacy submissions', () => {
    expect(isScoreSubmission(submission())).toBe(true);
    for (const controlType of ['keyboard', 'touch', 'gamepad', 'unknown']) {
      expect(isScoreSubmission({ ...submission(), controlType })).toBe(true);
    }
    for (const controlType of [null, 12, 'controller', 'Keyboard', {}, []]) {
      expect(isScoreSubmission({ ...submission(), controlType })).toBe(false);
    }
  });

  it('ranks a race on time and everything else on score', () => {
    const slowHighScore = entry({ playerId: 'a', score: 9999, elapsedTicks: 9000 });
    const fastLowScore = entry({ playerId: 'b', score: 10, elapsedTicks: 3000 });

    expect(compareEntries('sprint', fastLowScore, slowHighScore)).toBeLessThan(0);
    for (const mode of ['marathon', 'ultra', 'blitz', 'cosmic', 'architect'] as const) {
      expect(compareEntries(mode, slowHighScore, fastLowScore)).toBeLessThan(0);
    }
  });

  it.each(['marathon', 'ultra', 'blitz', 'cosmic', 'architect'] as const)('gives a %s tie to whoever set it more recently', (mode) => {
    const incumbent = entry({ playerId: 'a', createdAt: 1_000 });
    const newcomer = entry({ playerId: 'b', createdAt: 2_000 });

    expect(compareEntries(mode, newcomer, incumbent)).toBeLessThan(0);
  });

  it('numbers the ranks from one in ranking order', () => {
    const ranked = rankEntries('marathon', [
      entry({ playerId: 'a', score: 10 }),
      entry({ playerId: 'b', score: 30 }),
      entry({ playerId: 'c', score: 20 }),
    ]);

    expect(ranked.map((row) => [row.playerId, row.rank])).toEqual([
      ['b', 1],
      ['c', 2],
      ['a', 3],
    ]);
  });

  it('keeps the boards apart', () => {
    expect(leaderboardId('sprint', 'solo')).toBe('sprint:solo');
    expect(leaderboardId('sprint', 'coopStandard')).toBe('sprint:coopStandard');
    expect([
      leaderboardId('blitz', 'coopStandard'), leaderboardId('blitz', 'coopWide'),
      leaderboardId('ultra', 'coopStandard'), leaderboardId('ultra', 'coopWide'),
    ]).toEqual(['blitz:coopStandard', 'blitz:coopWide', 'ultra:coopStandard', 'ultra:coopWide']);
    expect(isLeaderboardScope('coop')).toBe(false);
  });

  it('does not rank or partition teams by player count', () => {
    expect(compareEntries('marathon', entry({ playerCount: 2 }), entry({ playerCount: 4 }))).toBe(0);
    expect(improvesOn('sprint', entry({ playerCount: 4 }), entry({ playerCount: 2 }))).toBe(false);
  });
});

describe.each(['marathon', 'sprint', 'ultra', 'blitz'] as const)('%s match eligibility', (gameMode) => {
  const request = { gameMode, seed: 42 };

  it.each([true, false])('shares one all-human Versus partition with local pilots=%s', (local) => {
    for (const playerCount of [2, 3, 4, 5, 6]) {
      const config = versusMatchConfig({ ...request, playerCount, playerOrder: [1, 0] });
      for (const board of config.boards) for (const player of board.players) player.local = local;
      expect(scoreScopeFor(config)).toBe('versus');
      expect(leaderboardId(gameMode, scoreScopeFor(config)!)).toBe(`${gameMode}:versus`);
    }
  });

  it('accepts true solo and every supported all-human co-op roster', () => {
    for (const local of [true, false]) {
      const solo = soloMatchConfig(request);
      solo.boards[0].players[0].local = local;
      expect(scoreScopeFor(solo)).toBe('solo');
      for (const playerCount of [2, 3, 4, 5, 6]) {
        for (const extended of [false, true]) {
          const config = coopMatchConfig({ ...request, playerCount, extended });
          for (const player of config.boards[0].players) player.local = local;
          config.boards[0].players[0].connected = false;
          expect(scoreScopeFor(config)).toBe(extended ? 'coopWide' : 'coopStandard');
        }
      }
    }
  });

  it('separates human War and Powers without admitting bots or caller-selected scope', () => {
    for (const powers of [false, true]) for (const local of [true, false]) {
      const config = versusMatchConfig({ ...request, playerCount: 3, war: true, powers, playerOrder: [2, 0, 1] });
      for (const board of config.boards) for (const player of board.players) player.local = local;
      expect(scoreScopeFor(config)).toBe(powers ? 'powers' : 'war');
      const payload = { ...submission({ gameMode, rulesVersion: scoreRulesVersionFor(gameMode, powers ? 'powers' : 'war') }),
        matchMode: 'versusWar', playerCount: 3, powers, playerOrder: [2, 0, 1] };
      expect(isScoreSubmission(payload)).toBe(true);
      for (const patch of [{ powers: undefined }, { powers: 1 }, { extended: false }, { scope: 'versus' }, { scope: 'onlineVersus' },
        { scoringPlayerId: 'p2' }, { playerOrder: [1, 1, 2] }, { bots: [] }]) {
        expect(isScoreSubmission({ ...payload, ...patch })).toBe(false);
      }
      config.boards[1].players[0].bot = { difficulty: 'normal' };
      expect(scoreScopeFor(config)).toBeNull();
    }
  });

  it('rejects bot-assisted, powered ordinary Versus, and malformed matches', () => {
    expect(scoreScopeFor(versusMatchConfig({ ...request, playerCount: 2, powers: true }))).toBeNull();
    for (const playerCount of [0, 1, 7]) {
      expect(scoreScopeFor(coopMatchConfig({ ...request, playerCount }))).toBeNull();
      expect(scoreScopeFor(versusMatchConfig({ ...request, playerCount }))).toBeNull();
    }
    const config = coopMatchConfig({ ...request, playerCount: 2 });
    config.boards[0].players[1].bot = { kind: 'heuristic', difficulty: 'normal' };
    expect(scoreScopeFor(config)).toBeNull();
    const duplicate = coopMatchConfig({ ...request, playerCount: 2 });
    duplicate.boards[0].players[1] = duplicate.boards[0].players[0];
    expect(scoreScopeFor(duplicate)).toBeNull();
    for (const seat of [0, 1]) {
      const bots = [];
      bots[seat] = { kind: 'heuristic', difficulty: 'normal' as const };
      expect(scoreScopeFor(versusMatchConfig({ ...request, playerCount: 2, bots }))).toBeNull();
    }
    const versus = versusMatchConfig({ ...request, playerCount: 2 });
    versus.boards[1].players[0] = versus.boards[0].players[0];
    expect(scoreScopeFor(versus)).toBeNull();
    const missing = versusMatchConfig({ ...request, playerCount: 2 });
    missing.boards[1].players = [];
    expect(scoreScopeFor(missing)).toBeNull();
    const duplicatedBoard = versusMatchConfig({ ...request, playerCount: 2 });
    duplicatedBoard.boards[1].boardId = duplicatedBoard.boards[0].boardId;
    expect(scoreScopeFor(duplicatedBoard)).toBeNull();
  });
});

describe('deciding what belongs on a board', () => {
  it('rejects a race that never reached its line goal', () => {
    expect(isEligible('sprint', { score: 5000, lines: 39, elapsedTicks: 100 })).toBe(false);
    expect(isEligible('sprint', { score: 0, lines: 40, elapsedTicks: 100 })).toBe(true);
  });

  it.each(['marathon', 'ultra', 'blitz'] as const)('requires a positive score in %s', (mode) => {
    expect(isEligible(mode, { score: 0, lines: 0, elapsedTicks: 100 })).toBe(false);
    expect(isEligible(mode, { score: 1, lines: 0, elapsedTicks: 100 })).toBe(true);
  });

  it('takes anything while the board still has room', () => {
    expect(qualifies('marathon', entry({ score: 1 }), null)).toBe(true);
  });

  it('takes the last slot on an exact tie, because the newcomer is more recent', () => {
    const cutoff = entry({ score: 5000, createdAt: 1_000 });
    const candidate = entry({ playerId: 'b', score: 5000, createdAt: 2_000 });

    expect(qualifies('marathon', candidate, cutoff)).toBe(true);
    expect(qualifies('marathon', entry({ playerId: 'c', score: 4999 }), cutoff)).toBe(false);
  });

  it('will not churn a player row for an equal score', () => {
    const existing = { score: 5000, lines: 40, elapsedTicks: 6000 };

    expect(improvesOn('marathon', { ...existing }, existing)).toBe(false);
    expect(improvesOn('marathon', { ...existing, score: 5001 }, existing)).toBe(true);
    expect(improvesOn('blitz', { ...existing, elapsedTicks: 1 }, existing)).toBe(false);
    expect(improvesOn('blitz', { ...existing, score: 5001 }, existing)).toBe(true);
    expect(improvesOn('sprint', { ...existing, elapsedTicks: 5999 }, existing)).toBe(true);
  });
});

describe('validating a submission', () => {
  it('accepts only supported rotation modes and defaults legacy omissions', () => {
    const solo = submission();
    const coop = { ...solo, matchMode: 'coop', playerCount: 2, extended: false, playerOrder: [0, 1] };
    for (const payload of [solo, coop]) {
      expect(isScoreSubmission(payload)).toBe(true);
      for (const rotationMode of ['srs', 'stable']) expect(isScoreSubmission({ ...payload, rotationMode })).toBe(true);
      for (const rotationMode of [null, 1, true, 'other', {}, []]) {
        expect(isScoreSubmission({ ...payload, rotationMode })).toBe(false);
      }
    }
  });

  it('accepts names up to twenty characters, but never twenty-one', () => {
    for (const length of [19, 20]) expect(isScoreSubmission(submission({ name: 'a'.repeat(length) }))).toBe(true);
    expect(isScoreSubmission(submission({ name: 'a'.repeat(21) }))).toBe(false);
  });
  it('accepts every current category but not removed scopes or raw match types', () => {
    for (const scope of LEADERBOARD_SCOPES) expect(isLeaderboardScope(scope)).toBe(true);
    expect(isLeaderboardScope('coop')).toBe(false);
    expect(isLeaderboardScope('online')).toBe(false);
    expect(isLeaderboardScope('onlineVersus')).toBe(false);
    expect(isLeaderboardScope('versusWar')).toBe(false);
  });

  it('validates the entire co-op roster before replaying', () => {
    const coop = {
      ...submission(), matchMode: 'coop', playerCount: 2, extended: false, playerOrder: [1, 0],
      frames: [{ tick: 5, playerId: 'p2', actions: ['hardDrop'] }],
    };
    expect(isScoreSubmission(coop)).toBe(true);
    for (const invalid of [
      { matchMode: 'versus' }, { matchMode: 'versusWar' },
      { playerCount: 1 }, { playerCount: 7 }, { playerCount: 2.5 },
      { extended: 'yes' }, { playerOrder: [0, 0] }, { playerOrder: [0] },
      { playerOrder: [0, 2] }, { playerOrder: [0, 0.5] },
      { frames: [{ tick: 5, playerId: 'p3', actions: ['hardDrop'] }] },
    ]) {
      expect(isScoreSubmission({ ...coop, ...invalid }), JSON.stringify(invalid)).toBe(false);
    }
  });

  it('accepts a well formed one', () => {
    expect(isScoreSubmission(submission())).toBe(true);
  });

  it.each([2, 3, 4, 5, 6])('validates a restricted %i-player versus replay and account payload', (playerCount) => {
    const versus = {
      ...submission(), matchMode: 'versus', playerCount,
      playerOrder: Array.from({ length: playerCount }, (_, index) => playerCount - index - 1),
      frames: Array.from({ length: playerCount }, (_, index) => ({
        tick: 5, playerId: `p${index + 1}`, actions: ['hardDrop'],
      })),
    };
    expect(isScoreSubmission(versus)).toBe(true);
    const { playerId: _playerId, name: _name, ...account } = versus;
    expect(isAccountScoreSubmission(account)).toBe(true);
    for (const field of ['playerId', 'ownerId', 'accountId', 'name', 'leaderboardName']) {
      expect(isAccountScoreSubmission({ ...account, [field]: 'chosen' })).toBe(false);
    }
    for (const invalid of [
      { matchMode: 'versusWar' }, { playerCount: 1 }, { playerCount: 7 }, { playerCount: 2.5 },
      { extended: false }, { powers: false }, { war: false }, { scoringPlayerId: 'p2' },
      { config: {} }, { bots: [] }, { replayTicks: 100 },
      { playerOrder: [0, 0] }, { playerOrder: [0] }, { playerOrder: [0, 4] },
      { frames: [{ tick: 5, playerId: `p${playerCount + 1}`, actions: ['hardDrop'] }] },
      { frames: [...versus.frames, versus.frames[0]] },
      { totalTicks: maxTicksFor('marathon') + 1 },
    ]) expect(isScoreSubmission({ ...versus, ...invalid }), JSON.stringify(invalid)).toBe(false);
    for (const rotationMode of ['srs', 'stable']) {
      expect(isScoreSubmission({ ...versus, rotationMode })).toBe(true);
    }
    expect(isScoreSubmission({ ...versus, rotationMode: 'other' })).toBe(false);
    expect(isScoreSubmission({ ...versus, softDropMultiplier: 10_000 })).toBe(false);
  });

  it('bounds aggregate input cadence across split frames and ignored solo identities', () => {
    const frames = Array.from({ length: 241 }, (_, index) => ({
      tick: 5,
      playerId: `alias${index}`,
      actions: ['rotateCw' as const],
    }));
    expect(isScoreSubmission(submission({ frames: frames.slice(0, 240) }))).toBe(true);
    expect(isScoreSubmission(submission({ frames }))).toBe(false);
  });

  it('bounds placement cadence per player and tick rather than per frame', () => {
    const first = { tick: 5, playerId: 'p1', actions: ['hardDrop' as const] };
    expect(isScoreSubmission(submission({ frames: [first, { ...first, tick: 6 }] }))).toBe(true);
    expect(isScoreSubmission(submission({ frames: [first, { ...first, playerId: 'alias' }] }))).toBe(false);
    expect(isScoreSubmission(submission({ frames: [{ ...first, actions: ['hardDrop', 'hardDrop'] }] }))).toBe(false);

    const coop = {
      ...submission(), matchMode: 'coop', playerCount: 2, extended: true, playerOrder: [1, 0],
      frames: [first, { ...first, playerId: 'p2' }],
    };
    expect(isScoreSubmission(coop)).toBe(true);
    expect(isScoreSubmission({ ...coop, frames: [...coop.frames, first] })).toBe(false);
  });

  it('allows zero-ARR, downward gestures, and split controls within the input cadence', () => {
    const actions: InputAction[] = [
      'softDropStart',
      ...Array<InputAction>(32).fill('moveLeft'),
      ...Array<InputAction>(20).fill('moveDown'),
      'softDropStop', 'rotateCw', 'rotateCw', 'hardDrop',
    ];
    expect(isScoreSubmission(submission({ frames: [{ tick: 5, playerId: 'p1', actions }] }))).toBe(true);
    expect(isScoreSubmission(submission({
      frames: actions.map((action) => ({ tick: 5, playerId: 'p1', actions: [action] })),
    }))).toBe(true);
  });

  it('keeps full input budgets independent across co-op players and ticks', () => {
    const actions: InputAction[] = Array<InputAction>(240).fill('rotateCw');
    const coop = {
      ...submission(), matchMode: 'coop', playerCount: 2, extended: false, playerOrder: [0, 1],
      frames: [
        { tick: 5, playerId: 'p1', actions },
        { tick: 5, playerId: 'p2', actions },
        { tick: 6, playerId: 'p1', actions },
      ],
    };
    expect(isScoreSubmission(coop)).toBe(true);
    expect(isScoreSubmission({
      ...coop, frames: [...coop.frames, { tick: 5, playerId: 'p1', actions: ['moveLeft'] }],
    })).toBe(false);
  });

  it('refuses a tick count that would pin the simulator', () => {
    expect(isScoreSubmission(submission({ totalTicks: maxTicksFor('marathon') + 1 }))).toBe(false);
    expect(isScoreSubmission(submission({ totalTicks: 0 }))).toBe(false);
  });

  it('caps Blitz solo and co-op replays at sixty seconds plus ten seconds of headroom', () => {
    expect(maxTicksFor('blitz')).toBe(4_200);
    expect(maxTicksFor('ultra')).toBe(7_800);
    const blitz = submission({ gameMode: 'blitz', totalTicks: 4_200 });
    for (const payload of [
      blitz,
      { ...blitz, matchMode: 'coop', playerCount: 2, extended: true, playerOrder: [1, 0] },
    ]) {
      expect(isScoreSubmission(payload)).toBe(true);
      expect(isScoreSubmission({ ...payload, totalTicks: 4_201 })).toBe(false);
      expect(isScoreSubmission({ ...payload, totalTicks: 7_800 })).toBe(false);
    }
    expect(isScoreSubmission({ ...blitz, gameMode: 'ultra', totalTicks: 7_800 })).toBe(true);
  });

  it('refuses a frame beyond the end of the run', () => {
    const frames = [{ tick: 601, playerId: 'p1', actions: ['hardDrop' as const] }];
    expect(isScoreSubmission(submission({ frames }))).toBe(false);
  });

  it('refuses an action the engine does not have', () => {
    const frames = [{ tick: 1, playerId: 'p1', actions: ['winTheGame'] }] as never;
    expect(isScoreSubmission(submission({ frames }))).toBe(false);
  });

  it('refuses junk in place of the whole payload', () => {
    expect(isScoreSubmission(null)).toBe(false);
    expect(isScoreSubmission('sure')).toBe(false);
    expect(isScoreSubmission(submission({ gameMode: 'cheatmode' as never }))).toBe(false);
    expect(isScoreSubmission(submission({ seed: -1 }))).toBe(false);
  });

  it('strips undeclared fields from ordinary score submissions', () => {
    const payload = { ...submission(), harmlessExtension: 'ignored' };
    expect(isScoreSubmission(payload)).toBe(true);
    expect(payload).not.toHaveProperty('harmlessExtension');
  });

  it('holds the soft drop setting to the range the slider offers', () => {
    expect(isScoreSubmission(submission({ softDropMultiplier: 60 }))).toBe(true);
    expect(isScoreSubmission(submission({ softDropMultiplier: 61 }))).toBe(false);
    expect(isScoreSubmission(submission({ softDropMultiplier: 4 }))).toBe(false);
  });
});

describe('score failure and retry contract', () => {
  it('accepts legacy results and rejects malformed or contradictory responses', () => {
    expect(isSubmitResult({ accepted: true, rank: 1 })).toBe(true);
    const withExtra = { accepted: true, rank: 1, harmlessExtension: 'ignored' };
    expect(isSubmitResult(withExtra)).toBe(true);
    expect(withExtra).not.toHaveProperty('harmlessExtension');
    expect(isSubmitResult({ accepted: false, rank: null, reason: 'invalid' })).toBe(true);
    expect(isSubmitResult({ accepted: false, rank: null, reason: 'busy', code: 'SCORE_QUEUE_BUSY', retryAfterMs: 5_000 })).toBe(true);
    for (const value of [
      null, {}, { accepted: 'true', rank: 1 }, { accepted: true },
      { accepted: true, rank: 0 }, { accepted: true, rank: 1, reason: 'invalid' },
      { accepted: false, rank: 1, reason: 'busy' }, { accepted: false, rank: null },
      { accepted: false, rank: null, reason: 'busy', code: 'made-up' },
      { accepted: false, rank: null, reason: 'busy', retryAfterMs: -1 },
      { accepted: false, rank: null, reason: 'busy', retryAfterMs: Infinity },
    ]) expect(isSubmitResult(value)).toBe(false);
  });

  it('does not mistake legacy invalid or leaderboard decisions for temporary failures', () => {
    expect(scoreFailureCode({ accepted: false, rank: null, reason: 'invalid' })).toBe('SCORE_INVALID');
    expect(scoreFailureCode({ accepted: false, rank: null, reason: 'busy' })).toBe('SCORE_QUEUE_BUSY');
    expect(scoreFailureCode({ accepted: false, rank: null, reason: 'notBetter', code: 'SCORE_VERIFY_TIMEOUT' })).toBeUndefined();
    expect(isRetryableScoreCode('SCORE_INVALID')).toBe(false);
    expect(isRetryableScoreCode('SCORE_PAYLOAD_INVALID')).toBe(false);
    // Replaying the same run is deterministic work, so another shard would time out again.
    expect(isRetryableScoreCode('SCORE_VERIFY_TIMEOUT')).toBe(false);
  });

  it('bounds attempts and jitter while honoring longer server cooldowns', () => {
    expect([1, 2, 3, 4].map((attempt) => scoreRetryDelay(attempt, 0))).toEqual([5_000, 10_000, 20_000, null]);
    expect(scoreRetryDelay(1, 1)).toBe(6_000);
    expect(scoreRetryDelay(1, 0, 20_000)).toBe(20_000);
    expect(scoreRetryDelay(1, 0, 60_001)).toBeNull();
    expect(scoreRetryDelay(1, 0, Infinity)).toBeNull();
    expect(scoreRetryDelay(0, 0)).toBeNull();
  });
});
