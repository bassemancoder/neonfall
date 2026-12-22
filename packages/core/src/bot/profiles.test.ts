import { describe, expect, it } from 'vitest';
import { GAME_MODE_IDS } from '../engine/modes';
import { MATCH_MODES } from '../game/Match';
import { botProfile } from './profiles';

const BOT_GAME_MODES = GAME_MODE_IDS;

describe('Difficulty timing', () => {
  it.each([
    { difficulty: 'easy', reactionTicks: 96, moveIntervalTicks: 28, lookahead: 0, beamWidth: 1, skilledMoves: false, avoidGhosts: false },
    { difficulty: 'normal', reactionTicks: 36, moveIntervalTicks: 10, lookahead: 1, beamWidth: 6, skilledMoves: true, avoidGhosts: true },
    { difficulty: 'hard', reactionTicks: 12, moveIntervalTicks: 4, lookahead: 2, beamWidth: 4, skilledMoves: true, avoidGhosts: true },
    { difficulty: 'ace', reactionTicks: 0, moveIntervalTicks: 1, lookahead: 2, beamWidth: 4, skilledMoves: true, avoidGhosts: true },
  ] as const)('uses the $difficulty pace and search bounds in every mode', ({ difficulty, ...limits }) => {
    for (const matchMode of MATCH_MODES) {
      for (const gameMode of BOT_GAME_MODES) {
        expect(botProfile(difficulty, matchMode, gameMode)).toMatchObject(limits);
      }
    }
  });
});

describe('four-line placement preferences', () => {
  it.each(['easy', 'normal'] as const)('uses the shared %s stack weights in every mode', (difficulty) => {
    for (const matchMode of MATCH_MODES) {
      for (const gameMode of BOT_GAME_MODES) {
        const war = matchMode === 'versusWar' || matchMode === 'teamWar';
        const sprint = gameMode === 'sprint';
        expect(botProfile(difficulty, matchMode, gameMode).weights).toEqual({
          landingHeight: -4.5,
          rowsCleared: sprint ? 3.42 * 2.2 : 3.42,
          rowTransitions: -3.22,
          columnTransitions: -9.35,
          holes: war ? -7.9 * 1.3 : -7.9,
          blocksAboveHoles: -2,
          wellSums: -3.39,
          fourLineWell: 0,
          fourLineClear: war ? 26 : sprint ? 2 : 14,
          ceiling: -12,
          overlap: matchMode === 'coop' || matchMode === 'teamWar' ? -6 : 0,
        });
      }
    }
  });

  it.each(['hard', 'ace'] as const)('lets %s prepare and cash out four-line clears without changing pace or safety weights', (difficulty) => {
    for (const matchMode of MATCH_MODES) {
      for (const gameMode of BOT_GAME_MODES) {
        const normal = botProfile('normal', matchMode, gameMode);
        expect(botProfile(difficulty, matchMode, gameMode)).toEqual({
          ...normal,
          reactionTicks: difficulty === 'hard' ? 12 : 0,
          moveIntervalTicks: difficulty === 'hard' ? 4 : 1,
          lookahead: 2,
          beamWidth: 4,
          weights: { ...normal.weights, fourLineClear: 120, fourLineWell: 10 },
        });
      }
    }
  });
});
