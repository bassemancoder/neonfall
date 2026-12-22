import { describe, expect, it } from 'vitest';
import { EXTENDED_BOARD } from '@neonfall/core/engine/constants';
import { soloMatchConfig, type MatchConfig, type PlayerDescriptor } from '@neonfall/core/game';
import { soleLocalPlayer } from './MatchSession';

function player(id: string, local: boolean, seat: number): PlayerDescriptor {
  return { id, name: id, local, seat };
}

function config(boards: PlayerDescriptor[][]): MatchConfig {
  return {
    ...soloMatchConfig({ gameMode: 'marathon', seed: 1 }),
    boards: boards.map((players, index) => ({
      boardId: `b${index + 1}`,
      players,
      dimensions: EXTENDED_BOARD,
    })),
  };
}

describe('deciding which seat this device plays', () => {
  it('answers with the one seat it claimed online', () => {
    const online = config([
      [player('p1', false, 0)],
      [player('p2', true, 0)],
      [player('p3', false, 0)],
    ]);
    expect(soleLocalPlayer(online)).toBe('p2');
  });

  it('answers with the pilot it claimed on a shared coop board', () => {
    const coop = config([[player('p1', false, 0), player('p2', true, 0), player('p3', false, 0)]]);
    expect(soleLocalPlayer(coop)).toBe('p2');
  });

  it('refuses to choose when everyone shares the screen', () => {
    const couch = config([[player('p1', true, 0)], [player('p2', true, 1)]]);
    expect(soleLocalPlayer(couch)).toBeNull();
  });

  it('refuses to choose when nobody here is playing', () => {
    const watching = config([[player('p1', false, 0)], [player('p2', false, 1)]]);
    expect(soleLocalPlayer(watching)).toBeNull();
  });

  it('answers for a solo game', () => {
    expect(soleLocalPlayer(config([[player('p1', true, 0)]]))).toBe('p1');
  });
});
