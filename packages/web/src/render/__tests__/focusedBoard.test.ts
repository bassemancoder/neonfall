import { describe, expect, it } from 'vitest';
import { focusedBoardIndex } from '../canvas2d/Canvas2DRenderer';
import type { RenderFrame } from '../Renderer';

/** Boards described by the pilots flying them, which is all the rule looks at. */
function frameOf(boards: string[][], localPlayerId: string | null): RenderFrame {
  return {
    boards: boards.map((pilots, index) => ({
      snapshot: {
        boardId: `b${index + 1}`,
        pilots: pilots.map((playerId) => ({ playerId })),
        players: [],
      },
      fx: [],
      rank: null,
    })) as unknown as RenderFrame['boards'],
    alpha: 0,
    delta: 0,
    reducedMotion: false,
    backgroundPieces: true, backgroundCollisions: true,
    wellEffects: true,
    focusLocal: true,
    identifying: [],
    localPlayerId,
    attackMode: false,
    review: false,
  };
}

describe('choosing which board to enlarge', () => {
  it('picks the board this device is playing', () => {
    expect(focusedBoardIndex(frameOf([['p1'], ['p2'], ['p3']], 'p2'))).toBe(1);
  });

  it('picks the shared board when the seat is a coop pilot', () => {
    expect(focusedBoardIndex(frameOf([['p1'], ['p2', 'p3', 'p4']], 'p3'))).toBe(1);
  });

  it('picks nothing when the device drives several seats', () => {
    // Everyone shares one screen in local multiplayer, so no board deserves the space.
    expect(focusedBoardIndex(frameOf([['p1'], ['p2']], null))).toBeNull();
  });

  it('picks nothing when the seat is not on any board', () => {
    expect(focusedBoardIndex(frameOf([['p1'], ['p2']], 'p9'))).toBeNull();
  });
});
