import { describe, expect, it } from 'vitest';
import { STANDARD_BOARD } from '@neonfall/core/engine/constants';
import type { BoardHud } from '../store';
import { humanSeatCount, localBoardIndex, touchInputEnabled } from './touchInput';

describe('counting the seats a person holds', () => {
  it('ignores CPU seats, so playing a bot keeps touch usable', () => {
    expect(humanSeatCount(2, [null, { difficulty: 'normal' }])).toBe(1);
    expect(humanSeatCount(4, [null, { difficulty: 'easy' }, { difficulty: 'hard' }, { difficulty: 'ace' }])).toBe(1);
  });

  it('counts every seat when nobody is a bot', () => {
    expect(humanSeatCount(2)).toBe(2);
    expect(humanSeatCount(3, [null, null, null])).toBe(3);
  });

  it('counts no human seats in an all-bot match', () => {
    expect(humanSeatCount(2, [{ difficulty: 'normal' }, { difficulty: 'hard' }])).toBe(0);
  });

  it('treats solo as one seat regardless of bots, which solo ignores', () => {
    expect(humanSeatCount(1, [{ difficulty: 'ace' }])).toBe(1);
  });
});

describe('when touch input is available', () => {
  it('is on for a single player', () => {
    expect(touchInputEnabled({ localSeats: 1, finished: false, paused: false })).toBe(true);
  });

  it('is off when watching an all-bot match', () => {
    expect(touchInputEnabled({ localSeats: 0, finished: false, paused: false })).toBe(false);
  });

  it('is off when several players share this device', () => {
    // One gesture surface cannot tell which of them meant it.
    expect(touchInputEnabled({ localSeats: 2, finished: false, paused: false })).toBe(false);
    expect(touchInputEnabled({ localSeats: 4, finished: false, paused: false })).toBe(false);
  });

  it('is on online, where this device owns exactly one seat', () => {
    expect(touchInputEnabled({ localSeats: 1, finished: false, paused: false })).toBe(true);
  });

  it('is off once the match is over or paused', () => {
    expect(touchInputEnabled({ localSeats: 1, finished: true, paused: false })).toBe(false);
    expect(touchInputEnabled({ localSeats: 1, finished: false, paused: true })).toBe(false);
  });
});

function board(boardId: string): BoardHud {
  return {
    boardId,
    dimensions: STANDARD_BOARD,
    status: 'playing',
    endReason: null,
    score: 0,
    lines: 0,
    level: 1,
    combo: -1,
    backToBack: false,
    piecesPlaced: 0,
    elapsedTicks: 0,
    players: [],
  };
}

describe('finding this device\'s board', () => {
  it('locates the board by id', () => {
    const boards = [board('b1'), board('b2'), board('b3')];
    expect(localBoardIndex(boards, 'b2')).toBe(1);
    expect(localBoardIndex(boards, 'b3')).toBe(2);
  });

  it('falls back to the first board when the id is unknown or missing', () => {
    const boards = [board('b1'), board('b2')];
    expect(localBoardIndex(boards, 'nope')).toBe(0);
    expect(localBoardIndex(boards, undefined)).toBe(0);
    expect(localBoardIndex([], 'b1')).toBe(0);
  });
});
