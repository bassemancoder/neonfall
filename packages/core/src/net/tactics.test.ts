import { describe, expect, it } from 'vitest';
import { STANDARD_BOARD } from '../engine/constants';
import { createTacticsState, tacticsPublicView, TACTICS_BOARD, TACTICS_MAX_PATH } from '../engine/tactics';
import { decodeTacticsView, encodeTacticsView, isTacticsLength, parseTacticsMove, parseTacticsReplay } from './tactics';

describe('parseTacticsMove', () => {
  it('keeps only the known fields of a well-formed move', () => {
    expect(parseTacticsMove({ turn: 3, pick: 1, fromHold: true, path: ['left', 'cw', 'down'], seconds: 5, extra: 1 }))
      .toEqual({ turn: 3, pick: 1, fromHold: true, path: ['left', 'cw', 'down'] });
  });

  it.each([
    ['not an object', 'move'],
    ['null', null],
    ['an array', []],
    ['a negative turn', { turn: -1, pick: 0, fromHold: false, path: [] }],
    ['a fractional pick', { turn: 0, pick: 0.5, fromHold: false, path: [] }],
    ['a non-boolean hold', { turn: 0, pick: 0, fromHold: 'yes', path: [] }],
    ['a missing path', { turn: 0, pick: 0, fromHold: false }],
    ['an unknown step', { turn: 0, pick: 0, fromHold: false, path: ['left', 'teleport'] }],
    ['an over-long path', { turn: 0, pick: 0, fromHold: false, path: Array(TACTICS_MAX_PATH + 1).fill('down') }],
  ])('rejects %s', (_, value) => {
    expect(parseTacticsMove(value)).toBeNull();
  });

  it('accepts a path at the exact limit', () => {
    expect(parseTacticsMove({ turn: 0, pick: 0, fromHold: false, path: Array(TACTICS_MAX_PATH).fill('down') })?.path)
      .toHaveLength(TACTICS_MAX_PATH);
  });

  it('carries a burn only when it is true, and refuses anything but a boolean', () => {
    const base = { turn: 1, pick: 0, fromHold: false, path: ['left'] };
    expect(parseTacticsMove({ ...base, burn: true })).toEqual({ ...base, burn: true });
    expect(parseTacticsMove({ ...base, burn: false })).toEqual(base);
    expect(parseTacticsMove({ ...base, burn: 'yes' })).toBeNull();
    expect(parseTacticsReplay({
      config: { seed: 1, players: 2, piecesPerPlayer: 4, firstPlayer: 0, rotationMode: 'srs' },
      turns: [{ ...base, turn: 0, burn: true, seconds: 3 }],
    })!.turns).toEqual([{ ...base, turn: 0, burn: true, seconds: 3 }]);
  });

  it('carries a blow only when it is true, and never together with a burn', () => {
    const base = { turn: 1, pick: 0, fromHold: false, path: ['left'] };
    expect(parseTacticsMove({ ...base, blow: true })).toEqual({ ...base, blow: true });
    expect(parseTacticsMove({ ...base, blow: false })).toEqual(base);
    expect(parseTacticsMove({ ...base, blow: 1 })).toBeNull();
    expect(parseTacticsMove({ ...base, burn: true, blow: true })).toBeNull();
    expect(parseTacticsReplay({
      config: { seed: 1, players: 2, piecesPerPlayer: 4, firstPlayer: 0, rotationMode: 'srs' },
      turns: [{ ...base, turn: 0, blow: true }],
    })!.turns).toEqual([{ ...base, turn: 0, blow: true }]);
  });
});

describe('Tactics wire view', () => {
  it('round-trips the public view without the seed', () => {
    const view = tacticsPublicView(createTacticsState({ seed: 99, players: 3, piecesPerPlayer: 6 }));
    view.grid.cells[view.grid.cells.length - 1] = 0x21;
    const wire = JSON.parse(JSON.stringify(encodeTacticsView(view))) as ReturnType<typeof encodeTacticsView>;
    expect(JSON.stringify(wire)).not.toContain('"seed"');
    const decoded = decodeTacticsView(wire)!;
    expect([...decoded.grid.cells]).toEqual([...view.grid.cells]);
    expect({ ...decoded, grid: null }).toEqual({ ...view, grid: null });
  });

  it('rejects a truncated grid', () => {
    const wire = encodeTacticsView(tacticsPublicView(createTacticsState({ seed: 1, players: 2, piecesPerPlayer: 4 })));
    expect(decodeTacticsView({ ...wire, cells: wire.cells.slice(1) })).toBeNull();
    expect(decodeTacticsView({ ...wire, cells: 'x' as never })).toBeNull();
  });

  it('decodes the shallow pit, and a legacy round restored on the standard well', () => {
    const shallow = encodeTacticsView(tacticsPublicView(createTacticsState({ seed: 1, players: 2, piecesPerPlayer: 4 })));
    expect(decodeTacticsView(shallow)!.grid.dimensions).toEqual(TACTICS_BOARD);
    const legacy = encodeTacticsView(tacticsPublicView(createTacticsState({ seed: 1, players: 2, piecesPerPlayer: 4 }, STANDARD_BOARD)));
    expect(decodeTacticsView(legacy)!.grid.dimensions).toEqual(STANDARD_BOARD);
  });

  it('recognises only the three lengths', () => {
    expect(['quick', 'standard', 'long'].every(isTacticsLength)).toBe(true);
    expect(isTacticsLength('epic')).toBe(false);
    expect(isTacticsLength(undefined)).toBe(false);
  });
});

describe('parseTacticsReplay', () => {
  const config = { seed: 7, players: 2, piecesPerPlayer: 2, firstPlayer: 1, rotationMode: 'srs' };
  const turns = [{ turn: 0, pick: 1, fromHold: false, path: ['left'], seconds: 12 }, { turn: 1, pick: 0, fromHold: true, path: [] }];

  it('keeps a well-formed game, with or without turn seconds', () => {
    expect(parseTacticsReplay({ config: { ...config, extra: 1 }, turns })).toEqual({ config, turns });
  });

  it.each([
    ['nothing', undefined],
    ['a missing seed', { config: { ...config, seed: undefined }, turns }],
    ['too many players', { config: { ...config, players: 7 }, turns }],
    ['a first player out of range', { config: { ...config, firstPlayer: 2 }, turns }],
    ['an unknown rotation mode', { config: { ...config, rotationMode: 'free' }, turns }],
    ['more turns than the game has', { config, turns: [...turns, ...turns, ...turns] }],
    ['a malformed turn', { config, turns: [{ ...turns[0], path: ['teleport'] }] }],
    ['a null turn', { config, turns: [null] }],
    ['a non-object turn', { config, turns: [7, 'left'] }],
    ['an out-of-range turn time', { config, turns: [{ ...turns[0], seconds: 61 }] }],
  ])('rejects %s', (_, value) => {
    expect(parseTacticsReplay(value)).toBeNull();
  });
});
