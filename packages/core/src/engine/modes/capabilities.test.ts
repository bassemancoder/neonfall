import { describe, expect, it } from 'vitest';
import { GAME_MODE_IDS } from './GameMode';
import { isRecordableGameMode, isRoomGameMode } from './capabilities';

describe('game mode capabilities', () => {
  it('intentionally admits the seven supported modes for rooms and recordings', () => {
    const supported = ['marathon', 'sprint', 'ultra', 'blitz', 'chill', 'cosmic', 'architect'];
    expect(GAME_MODE_IDS.filter(isRoomGameMode)).toEqual(supported);
    expect(GAME_MODE_IDS.filter(isRecordableGameMode)).toEqual(supported);
  });

  it.each(['unknown', 'futureMode', 'Architect', '', null, undefined, 0, {}, []])(
    'rejects unsupported capability input %j', (value) => {
      expect(isRoomGameMode(value)).toBe(false);
      expect(isRecordableGameMode(value)).toBe(false);
    },
  );
});
