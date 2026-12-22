import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { localMatchConfig, matchFingerprint, playMatchReplay, soloMatchConfig } from '@neonfall/core/game';
import { LEADERBOARD_SCOPES, PUBLIC_REPLAY_VERSION, RANKED_GAME_MODE_IDS, leaderboardMatchMode, leaderboardMatchReplay, leaderboardSupportsMode } from '@neonfall/core/net';
import { decodeLeaderboardReplay, encodeLeaderboardReplay } from '../replay/LeaderboardReplay';
import { DAILY_REPLAY_MAX_BYTES, DAILY_REPLAY_VERSION, DAILY_RULES_VERSION, MAX_REPLAY_FRAMES, dailyChallengeId, dailyWindow, isDailyScoreSubmission, type DailyChallenge, type DailyReplayRecording, type DailyScoreSubmission } from '@neonfall/core/net';
import { MAX_BODY_BYTES, MAX_INFLATED_BYTES, readJsonBody } from '../../http/body';
import { decodeDailyReplay, encodeDailyReplay, MAX_COMPRESSED_DAILY_REPLAY_BYTES } from './DailyReplay';
import { encodeReplayRecording } from '../replay/ReplayRecording';

const window = dailyWindow(Date.parse('2026-09-16T12:00:00Z'));
const challenge: DailyChallenge = { ...window, id: dailyChallengeId(window.date, 'marathon'), mode: 'marathon', seed: 42, rulesVersion: DAILY_RULES_VERSION };
const submission: DailyScoreSubmission = {
  rulesVersion: DAILY_RULES_VERSION,
  challengeId: challenge.id, softDropMultiplier: 40, rotationMode: 'stable', totalTicks: 200,
  claim: { score: 99999, lines: 99999, elapsedTicks: 1 },
  frames: [
    { tick: 20, playerId: 'private', actions: ['hardDrop'] },
    { tick: 10, playerId: 'anything', actions: ['rotateCw'] },
    { tick: 10, playerId: 'else', actions: ['moveLeft', 'hardDrop'] },
    { tick: 30, playerId: 'ignored', actions: [] },
    { tick: 200, playerId: 'tail', actions: ['hold'] },
  ],
};

describe('stored daily recordings', () => {
  it('encodes current Architect ordinary recordings but never admits Architect Daily recordings', async () => {
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    const stored = await encodeLeaderboardReplay({ version: 1, config, totalTicks: 1, frames: [] });
    expect(stored).not.toBeNull();
    const ordinaryRecording = {
      version: PUBLIC_REPLAY_VERSION, gameMode: 'architect', scope: 'solo', seed: 7, extended: false,
      players: [{ rotationMode: 'srs', softDropMultiplier: 20 }], playerOrder: [0], frames: [], totalTicks: 1,
    };
    const board = { gameMode: 'architect', scope: 'solo' } as const;
    expect(await decodeLeaderboardReplay(stored!, board)).toEqual(ordinaryRecording);
    expect(await decodeLeaderboardReplay(await encodeReplayRecording(ordinaryRecording), board)).toEqual(ordinaryRecording);
    const unknownModeRecording = { ...ordinaryRecording, gameMode: 'unknown' };
    await expect(decodeLeaderboardReplay(await encodeReplayRecording(unknownModeRecording), board))
      .rejects.toThrow('Invalid leaderboard replay');
    const architectChallenge = {
      ...challenge, id: `daily:${window.date}:architect`, mode: 'architect' as DailyChallenge['mode'],
    };
    await expect(encodeDailyReplay(architectChallenge, {
      ...submission, challengeId: architectChallenge.id,
    }, 100)).rejects.toThrow('Invalid daily replay');
    const dailyRecording = {
      version: DAILY_REPLAY_VERSION, challenge: architectChallenge, softDropMultiplier: 20,
      rotationMode: 'srs', totalTicks: 1, frames: [],
    } satisfies DailyReplayRecording;
    await expect(decodeDailyReplay(await encodeReplayRecording(dailyRecording), architectChallenge))
      .rejects.toThrow('Invalid daily replay');
  });

  it.each(RANKED_GAME_MODE_IDS)('shares the codec with all %s leaderboard scopes while stripping private configuration', async (gameMode) => {
    for (const scope of LEADERBOARD_SCOPES.filter((candidate) => leaderboardSupportsMode(candidate, gameMode))) for (const playerCount of scope === 'solo' ? [1] : scope === 'teamWar' ? [4] : [2, 4, 5, 6]) {
      const matchMode = leaderboardMatchMode(scope);
      const config = localMatchConfig({ gameMode, matchMode, playerCount, playerOrder: [1, 0, 3, 2],
        extended: scope === 'coopWide', powers: scope === 'powers', seed: 42, matchId: 'private-room-id' });
      for (const player of config.boards.flatMap((board) => board.players)) {
        player.name = 'Private participant';
        player.config = { rotationMode: player.seat % 2 ? 'stable' : 'srs', softDropMultiplier: 20 + player.seat };
      }
      const replay = { version: 1 as const, config, totalTicks: 100, frames: [
        { tick: 1, playerId: 'p1', actions: ['rotateCw' as const] },
        { tick: 1, playerId: 'p1', actions: ['hardDrop' as const] },
      ] };
      const stored = await encodeLeaderboardReplay(replay);
      expect(stored).not.toBeNull();
      const recording = await decodeLeaderboardReplay(stored!, { gameMode, scope });
      expect(recording.scope).toBe(scope);
      for (const board of config.boards) for (const player of board.players) player.local = false;
      const hosted = await encodeLeaderboardReplay(replay);
      expect(await decodeLeaderboardReplay(hosted!, { gameMode, scope })).toEqual(recording);
      expect(recording.frames).toEqual(replay.frames);
      expect(recording.players).toEqual([...config.boards.flatMap((board) => board.players)]
        .sort((left, right) => left.seat - right.seat).map((player) => player.config));
      expect(JSON.stringify(recording)).not.toMatch(/private|Private|matchId|name|connected|ping/);
      expect(matchFingerprint(playMatchReplay(leaderboardMatchReplay(recording))))
        .toBe(matchFingerprint(playMatchReplay(replay)));
      expect(await encodeLeaderboardReplay({ ...replay, config: { ...config, maxDurationTicks: 100 } })).toBeNull();
      expect(await encodeLeaderboardReplay({ ...replay, totalTicks: 216001 })).toBeNull();
    }
  });

  it('copies only canonical inputs, preserving same-tick order and the verified terminal tick', async () => {
    const frames = submission.frames.map((frame) => ({ ...frame, ownerId: 'never-public' }));
    const stored = await encodeDailyReplay(challenge, { ...submission, frames }, 100);
    const recording = await decodeDailyReplay(stored, challenge);
    expect(recording).toEqual({
      version: DAILY_REPLAY_VERSION, challenge, totalTicks: 100, softDropMultiplier: 40, rotationMode: 'stable',
      frames: [
        { tick: 10, playerId: 'p1', actions: ['rotateCw'] },
        { tick: 10, playerId: 'p1', actions: ['moveLeft', 'hardDrop'] },
        { tick: 20, playerId: 'p1', actions: ['hardDrop'] },
      ],
    });
    expect(JSON.stringify(recording)).not.toMatch(/private|ownerId|never-public|claim/);
    expect(frames[0].playerId).toBe('private');
    expect(stored.replayId).not.toBe((await encodeDailyReplay(challenge, submission, 100)).replayId);
    await expect(decodeDailyReplay(stored, { ...challenge, seed: 99 })).rejects.toThrow('Invalid daily replay');
  });

  it('bounds compressed input and decompressed output, rejecting corrupt or unsupported recordings', async () => {
    const stored = await encodeDailyReplay(challenge, submission, 100);
    await expect(decodeDailyReplay({ ...stored, replayData: 'not base64!' }, challenge)).rejects.toThrow();
    for (const replayVersion of [0, DAILY_REPLAY_VERSION + 1]) {
      await expect(decodeDailyReplay({ ...stored, replayVersion: replayVersion as typeof DAILY_REPLAY_VERSION }, challenge)).rejects.toThrow('Unsupported');
    }
    await expect(decodeDailyReplay({ ...stored, replayData: 'A'.repeat(MAX_COMPRESSED_DAILY_REPLAY_BYTES * 2) }, challenge)).rejects.toThrow('Unsupported');
    const bomb = await promisify(gzip)(Buffer.alloc(DAILY_REPLAY_MAX_BYTES));
    await expect(decodeDailyReplay({ ...stored, replayData: bomb.toString('base64') }, challenge)).rejects.toThrow();
  });

  it('retains a large sparse hour-long input log within the document budget', async () => {
    const frames = Array.from({ length: 60000 }, (_, index) => ({ tick: index * 3 + 1, playerId: 'p1', actions: ['moveLeft'] as const }));
    const run = { ...submission, totalTicks: 216000, frames: frames.map((frame) => ({ ...frame, actions: [...frame.actions] })) };
    const stored = await encodeDailyReplay(challenge, run, 216000);
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThan(1_900_000);
    expect(await decodeDailyReplay(stored, challenge)).toMatchObject({ totalTicks: 216000, frames: run.frames });
  });

  it('retains an HTTP-admitted near-limit upload even when canonical player IDs grow', async () => {
    const frames: DailyScoreSubmission['frames'] = Array.from({ length: MAX_REPLAY_FRAMES }, (_, index) => ({
      tick: index + 1, playerId: 'a', actions: ['hold'],
    }));
    const run = { ...submission, totalTicks: 216000, frames };
    let lower = 0;
    let upper = frames.length;
    while (lower < upper) {
      const count = Math.ceil((lower + upper) / 2);
      if (Buffer.byteLength(JSON.stringify({ ...run, frames: frames.slice(0, count) })) <= MAX_INFLATED_BYTES) lower = count;
      else upper = count - 1;
    }
    run.frames = frames.slice(0, lower);
    const raw = Buffer.from(JSON.stringify(run));
    expect(raw.length).toBeLessThanOrEqual(MAX_INFLATED_BYTES);
    expect(raw.length).toBeGreaterThan(MAX_INFLATED_BYTES - 100);
    expect(isDailyScoreSubmission(run)).toBe(true);
    const compressed = await promisify(gzip)(raw);
    expect(compressed.length).toBeLessThanOrEqual(MAX_BODY_BYTES);
    const request = Readable.from([compressed]) as unknown as IncomingMessage;
    request.headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
    const body = await readJsonBody(request);
    expect(body.ok).toBe(true);
    if (!body.ok || !isDailyScoreSubmission(body.value)) throw new Error('Expected admitted replay payload');
    const stored = await encodeDailyReplay(challenge, body.value, 216000);
    const recording = await decodeDailyReplay(stored, challenge);
    expect(recording.frames).toHaveLength(lower);
    expect(recording.frames.every((frame) => frame.playerId === 'p1')).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(recording))).toBeGreaterThan(MAX_INFLATED_BYTES);
    expect(Buffer.byteLength(JSON.stringify(recording))).toBeLessThan(DAILY_REPLAY_MAX_BYTES - 8192);

    const oversized = Buffer.from(JSON.stringify({ ...run, frames: frames.slice(0, lower + 1) }));
    const oversizedRequest = Readable.from([await promisify(gzip)(oversized)]) as unknown as IncomingMessage;
    oversizedRequest.headers = request.headers;
    expect(await readJsonBody(oversizedRequest)).toEqual({ ok: false, error: 'tooLarge' });
  });
});