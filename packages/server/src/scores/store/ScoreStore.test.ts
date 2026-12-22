import { describe, expect, it } from 'vitest';
import { BOARD_CAPACITY, MAX_SCORES_PER_PLAYER } from '@neonfall/core/net';
import { MemoryScoreStore, type BoardKey, type ScoreRecord } from './ScoreStore';

const controls = ['keyboard', 'touch', 'gamepad', 'unknown'] as const;
const solo: BoardKey = { gameMode: 'marathon', scope: 'solo' };

function entry(overrides: Partial<ScoreRecord> = {}): ScoreRecord {
  return {
    playerId: 'account-one', playerCount: 1, controlType: 'keyboard', blockGeometry: 'planar', source: 'local',
    name: 'Ada', country: 'CA', score: 1000, lines: 40, level: 1,
    elapsedTicks: 1000, piecesPlaced: 10, createdAt: 1, ...overrides,
  };
}

describe('memory account/input score slots', () => {
  it('retains planar and projected bests independently for one input', async () => {
    const store = new MemoryScoreStore();
    const planar = entry({ score: 3000, replayHash: 'planar' });
    const projected = entry({ blockGeometry: 'projected3d', score: 2000, replayHash: 'projected' });
    expect(await store.put(solo, planar)).toBe('written');
    expect(await store.put(solo, projected)).toBe('written');
    expect(await store.top(solo)).toEqual([planar, projected]);
    expect(await store.put(solo, { ...projected, score: 2500, replayHash: 'projected-better' })).toBe('written');
    expect(await store.top(solo)).toEqual([planar, { ...projected, score: 2500, replayHash: 'projected-better' }]);
  });

  it('retains exactly four independent slots per owner and mode/scope across repeated improvements', async () => {
    const store = new MemoryScoreStore();
    const boards: BoardKey[] = [solo, { ...solo, scope: 'versus' }, { ...solo, gameMode: 'ultra' }];
    for (const [boardIndex, board] of boards.entries()) {
      for (const playerId of ['account-one', 'account-two']) {
        for (const [index, controlType] of controls.entries()) {
          const original = entry({
            playerId, controlType, playerCount: board.scope === 'solo' ? 1 : 2,
            score: 1000 - index * 100 + boardIndex * 10,
          });
          expect(await store.put(board, original)).toBe('written');
          expect(await store.put(board, { ...original, score: original.score + 1 })).toBe('written');
        }
      }
    }
    for (const [boardIndex, board] of boards.entries()) {
      const rows = await store.top(board);
      expect(rows).toHaveLength(2 * MAX_SCORES_PER_PLAYER);
      for (const playerId of ['account-one', 'account-two']) {
        const own = rows.filter((row) => row.playerId === playerId);
        expect(own.map((row) => row.controlType)).toEqual(controls);
        expect(own.map((row) => row.score)).toEqual(controls.map((_, index) => 1001 - index * 100 + boardIndex * 10));
      }
    }
  });

  it.each(['marathon', 'sprint'] as const)('keeps strict same-slot improvement for %s without comparing other inputs', async (gameMode) => {
    const store = new MemoryScoreStore();
    const board = { ...solo, gameMode };
    const keyboard = entry({ replayHash: 'keyboard', score: 2000, elapsedTicks: 500 });
    const touch = entry({ controlType: 'touch', replayHash: 'touch', score: 1000, elapsedTicks: 1000 });
    expect(await store.put(board, keyboard)).toBe('written');
    expect(await store.put(board, touch)).toBe('written');
    for (const difference of [0, 1]) {
      expect(await store.put(board, { ...touch, replayHash: 'weaker', source: 'online',
        score: touch.score - difference, elapsedTicks: touch.elapsedTicks + difference })).toBe('notBetter');
      expect(await store.top(board)).toEqual([keyboard, touch]);
    }
    const improved = { ...touch, replayHash: 'improved', source: 'online' as const, score: 1500, elapsedTicks: 750 };
    expect(await store.put(board, improved)).toBe('written');
    expect(await store.top(board)).toEqual([keyboard, improved]);
  });

  it.each(controls)('shares the %s slot between local and online while preserving other recordings', async (controlType) => {
    const store = new MemoryScoreStore();
    const otherControl = controls.find((control) => control !== controlType)!;
    const other = entry({ controlType: otherControl, score: 3000, replayHash: 'other',
      replayId: '00000000-0000-4000-8000-000000000001', replayVersion: 2, replayData: 'other-recording' });
    const local = entry({ controlType, replayHash: 'local',
      replayId: '00000000-0000-4000-8000-000000000002', replayVersion: 2, replayData: 'local-recording' });
    await store.put(solo, other);
    await store.put(solo, local);
    const online = { ...local, score: 2000, source: 'online' as const, replayHash: 'online',
      replayId: '00000000-0000-4000-8000-000000000003', replayData: 'online-recording' };
    expect(await store.put(solo, online)).toBe('written');
    expect(await store.put(solo, { ...online, source: 'local', replayData: 'relabelled' })).toBe('saved');
    expect(await store.put(solo, local)).toBe('notBetter');
    expect(await store.top(solo)).toEqual([
      expect.objectContaining({ controlType: otherControl, score: 3000, source: 'local', replayId: other.replayId }),
      expect.objectContaining({ controlType, score: 2000, source: 'online', replayId: online.replayId }),
    ]);
    expect((await store.top(solo)).every((row) => !('replayData' in row))).toBe(true);
    expect(await store.leader(solo, other.replayId!)).toEqual(other);
    expect(await store.put(solo, entry({ controlType, score: 4000, replayHash: 'metadata-only' }))).toBe('written');
    expect(await store.leader(solo, online.replayId)).not.toHaveProperty('replayData');
  });

  it.each([undefined, null, 'mouse', 'controller', '', 0, false, {}, ['keyboard']])(
    'rejects invalid input %j before creating an extra slot', async (controlType) => {
      const store = new MemoryScoreStore();
      await store.put(solo, entry());
      await expect(store.put(solo, entry({ controlType: controlType as never }))).rejects.toThrow('Invalid leaderboard control type');
      expect(await store.top(solo)).toEqual([entry()]);
    },
  );

  it('caps rows at 200 rather than accounts and trims individual slots', async () => {
    const store = new MemoryScoreStore();
    for (let index = 0; index < BOARD_CAPACITY; index++) {
      await store.put(solo, entry({
        playerId: `account-${Math.floor(index / MAX_SCORES_PER_PLAYER)}`,
        controlType: controls[index % MAX_SCORES_PER_PLAYER]!, score: 2000 - index,
      }));
    }
    const keyboard = entry({ playerId: 'new-owner', score: 4000 });
    const touch = entry({ ...keyboard, controlType: 'touch', score: 1900, createdAt: 2 });
    await store.put(solo, keyboard);
    await store.put(solo, touch);
    const rows = await store.top(solo);
    expect(rows).toHaveLength(BOARD_CAPACITY);
    expect(rows.filter((row) => row.playerId === 'new-owner')).toEqual([keyboard, touch]);
    expect(rows.filter((row) => row.playerId === 'account-49').map((row) => row.controlType)).toEqual(['keyboard', 'touch']);
  });
});
