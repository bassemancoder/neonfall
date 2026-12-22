import { afterEach, describe, expect, it, vi } from 'vitest';
import { cellIndex, cloneGrid, packCell } from '@neonfall/core/engine/board';
import { PIECE_CELL_VALUE } from '@neonfall/core/engine/pieces';
import {
  applyTacticsTurn, createTacticsState, replayTactics, spawnTacticsPiece, stepTacticsPiece, tacticsCurrentPlayer,
  tacticsPublicView, TACTICS_ANIMATION_MS, TACTICS_DANGER_ROWS, TACTICS_MAX_PATH,
  type TacticsOutcome, type TacticsTurn,
} from '@neonfall/core/engine/tactics';
import { bindingsFromSettings } from '@/input/bindings';
import { DEFAULT_PAD_LAYOUT } from '@/input/gamepad/padBindings';
import { PAD_BUTTON, padButtonRaw, padCode, type PadSnapshot } from '@/input/gamepad/gamepad';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '@/input/settings';
import { softDropTicks } from '@neonfall/core/engine/timing';
import { TICK_MS } from '@neonfall/core/host';
import {
  chipAwards, cpuStepMs, canSwap, draftAlong, draftAwards, draftBlowPreview, draftBurnPreview, draftFrame, draftGhost, draftTurn, nextAction,
  pieceCells, startDraft, stepDraft, watchedDraft, type TacticsDraft,
} from './draft';
import { landedDuration } from './useTurnAnimation';
import { nextPlayback, PLAYBACK_LAND_MS, PLAYBACK_SPAWN_MS, previousTurn, seekTurn } from './playback';
import { keyCommand, padCommand, TACTICS_FIXED_CONTROLS } from './tacticsInput';
import { TacticsControls } from './tacticsControls';
import {
  clearTacticsGame, loadTacticsGame, randomFirstPlayer, saveTacticsGame, type TacticsLocalGame,
} from './tacticsStorage';
import { tacticsSound } from './useTacticsAudio';
import { outcomeText } from './outcomeText';

const config = { seed: 17, players: 2, piecesPerPlayer: 4 };

describe('Tactics Advanced previews', () => {
  // An O burning next to a five-block column: two blocks burn and three would fall.
  const burnScene = () => {
    const base = createTacticsState(config);
    const empty = { ...base, market: ['O' as const, ...base.market.slice(1)] };
    const draft = { ...startDraft(empty, 0, false)!, action: 'burn' as const };
    const column = Math.min(...draftGhost(empty, draft).map((cell) => cell.x)) - 1;
    const grid = cloneGrid(empty.grid);
    const { height } = grid.dimensions;
    for (let y = height - 5; y < height; y++) grid.cells[cellIndex(grid.dimensions, column, y)] = packCell(PIECE_CELL_VALUE.I, 2);
    return { state: { ...empty, grid }, draft };
  };

  it('draws the burn and blow previews in standard play', () => {
    const { state, draft } = burnScene();
    const frame = draftFrame(state, draft, 0, false);
    expect(frame.ghost).toEqual(draftGhost(state, draft));
    expect(frame.burnTargets).toEqual(draftBurnPreview(state, draft)!.targets);
    expect(frame.burnFalling).toHaveLength(3);
    const blowing = { ...draft, action: 'blow' as const };
    expect(draftFrame(state, blowing, 0, false).blow).toEqual(draftBlowPreview(state, blowing));
  });

  it('keeps the ghost and its dashed outline but hides what the drop would do', () => {
    const { state, draft } = burnScene();
    const frame = draftFrame(state, draft, 1, true);
    expect(frame.piece).toEqual({ cells: pieceCells(draft.piece), type: draft.piece.type, seat: 1 });
    expect(frame.ghost).toEqual(draftGhost(state, draft));
    expect(frame.burnTargets).toEqual([]);
    expect(frame.burnFalling).toBeNull();
    expect(frame.blow).toBeNull();
    const blown = draftFrame(state, { ...draft, action: 'blow' }, 1, true);
    expect(blown.burnTargets).toBeNull();
    expect(blown.blow).toEqual({ left: [], right: [], knocked: [], falling: [] });
    const built = draftFrame(state, { ...draft, action: 'build' }, 1, true);
    expect([built.burnTargets, built.blow]).toEqual([null, null]);
    expect(draftFrame(state, null, 0, true)).toMatchObject({ piece: null, ghost: null, burnTargets: null, blow: null });
  });

  it('hides the points preview in Advanced and shows a landed turn\'s points in every game', () => {
    const { state, draft } = burnScene();
    const view = tacticsPublicView(state);
    expect(chipAwards(view, draft, false, null)).toEqual({ awards: draftAwards(view, draft), landed: false });
    expect(chipAwards(view, draft, true, null)).toBeNull();
    expect(chipAwards(view, { ...draft, turn: 3 }, false, null)).toBeNull();
    const landed = { id: 1, awards: [20, -5] };
    expect(chipAwards(view, draft, true, landed)).toEqual({ awards: [20, -5], landed: true });
    expect(chipAwards(view, draft, false, landed)).toEqual({ awards: [20, -5], landed: true });
  });

  it('keeps a landed turn\'s points up for the animation and never less than its usual length', () => {
    expect(landedDuration(null)).toBe(TACTICS_ANIMATION_MS);
    expect(landedDuration(TACTICS_ANIMATION_MS / 2)).toBe(TACTICS_ANIMATION_MS);
    expect(landedDuration(TACTICS_ANIMATION_MS + 500)).toBe(TACTICS_ANIMATION_MS + 500);
  });
});

describe('Tactics steering draft', () => {
  const view = tacticsPublicView(createTacticsState(config));

  it('starts at spawn from either playable market piece or the hold and records only accepted steps', () => {
    expect(startDraft(view, 1, false)!.piece.type).toBe(view.market[1]);
    expect(startDraft(view, 2, false)).toBeNull();
    expect(startDraft(view, 0, false)!.piece.type).toBe(view.market[0]);
    const draft = startDraft(view, 0, true)!;
    expect(draft).toMatchObject({ turn: 0, pick: 0, fromHold: true, path: [] });
    expect(draft.piece.type).toBe(view.holds[0]);
    let moved = draft;
    for (let step = 0; step < 12; step++) moved = stepDraft(view, moved, 'left');
    // The wall stops the piece, and refused steps leave the path unchanged, exactly as the rules would.
    expect(moved.path.length).toBeLessThan(12);
    expect(stepDraft(view, moved, 'left')).toBe(moved);
    expect(draftTurn(moved)).toEqual({ turn: 0, pick: 0, fromHold: true, path: moved.path });
  });

  it('keeps steering after endless left-right wiggling, with a path the rules still accept', () => {
    const state = createTacticsState(config);
    const replay = (draft: TacticsDraft) => {
      let piece = spawnTacticsPiece(view.grid, draft.piece.type, view.config.blockGeometry)!;
      for (const step of draft.path) piece = stepTacticsPiece(view.grid, piece, step, view.config.rotationMode)!;
      return piece;
    };
    let draft = startDraft(view, 0, false)!;
    for (let swipe = 0; swipe < 400; swipe++) draft = stepDraft(view, draft, swipe % 2 === 0 ? 'left' : 'right');
    expect(draft.path.length).toBeLessThanOrEqual(1);
    const moved = stepDraft(view, draft, 'left');
    expect(moved).not.toBe(draft);
    expect(moved.piece.x).toBe(draft.piece.x - 1);

    // Distinct states all the way down (no loops to cut) still stay within the limit.
    draft = startDraft(view, 0, false)!;
    for (let row = 0; row < 30; row++) {
      for (const step of ['left', 'right'] as const) {
        for (let column = 0; column < 12; column++) draft = stepDraft(view, draft, step);
        draft = stepDraft(view, draft, 'down');
        expect(draft.path.length).toBeLessThanOrEqual(TACTICS_MAX_PATH);
        expect(replay(draft)).toEqual(draft.piece);
      }
    }
    draft = stepDraft(view, stepDraft(view, draft, 'cw'), 'left');
    expect(replay(draft)).toEqual(draft.piece);
    expect(applyTacticsTurn(state, draftTurn(draft)).ok).toBe(true);
  });

  it('lands the ghost where the rules would lock the piece', () => {
    const draft = stepDraft(view, startDraft(view, 0, false)!, 'right');
    const ghost = draftGhost(view, draft);
    const state = replayTactics(config, [draftTurn(draft) as TacticsTurn]);
    const ghostCells = new Set(ghost.map((cell) => `${cell.x},${cell.y}`));
    const locked = new Set<string>();
    const { width, height } = state.grid.dimensions;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) if (state.grid.cells[y * width + x] !== 0) locked.add(`${x},${y}`);
    }
    expect(locked).toEqual(ghostCells);
    expect(pieceCells(draft.piece)).toHaveLength(4);
  });

  it('plays a known path out step by step and tolerates an over-long count', () => {
    const turn: TacticsTurn = { turn: 0, pick: 0, fromHold: true, path: ['left', 'cw', 'down'] };
    expect(draftAlong(view, turn, 0)!.path).toEqual([]);
    expect(draftAlong(view, turn, 2)!.path).toEqual(['left', 'cw']);
    expect(draftAlong(view, turn, 99)).toEqual(draftAlong(view, turn, 3));
    expect(draftAlong(view, { ...turn, pick: 7, fromHold: false }, 1)).toBeNull();
  });

  it('shows a watcher the default piece until the steering player moves', () => {
    expect(watchedDraft(view, false, null, 0)).toEqual(startDraft(view, 0, false));
    const turn: TacticsTurn = { turn: 0, pick: 0, fromHold: true, path: ['left', 'left'] };
    expect(watchedDraft(view, false, turn, 1)).toEqual(draftAlong(view, turn, 1));
    expect(watchedDraft(view, false, turn, 1)!.piece.type).toBe(view.holds[0]);
    // A move left over from an earlier turn is ignored rather than drawn on the new board.
    expect(watchedDraft(view, false, { ...turn, turn: 5 }, 2)).toEqual(startDraft(view, 0, false));
    expect(watchedDraft(view, true, turn, 2)).toBeNull();
  });

  it('allows changing the piece only while part of it is above the danger line', () => {
    const line = view.grid.dimensions.visibleTop + TACTICS_DANGER_ROWS;
    const above = (draft: TacticsDraft) => pieceCells(draft.piece).filter((cell) => cell.y < line).length;
    // Rotated so even an I spans several rows and must straddle the line on the way down.
    let draft = stepDraft(view, startDraft(view, 0, false)!, 'cw');
    let straddled = false;
    while (canSwap(view, draft)) {
      expect(above(draft)).toBeGreaterThan(0);
      straddled ||= above(draft) < 4;
      const next = stepDraft(view, draft, 'down');
      expect(next).not.toBe(draft);
      draft = next;
    }
    // Still swappable while crossing the line; locked only once every cell is below it.
    expect(straddled).toBe(true);
    expect(above(draft)).toBe(0);
  });

  it('previews exactly the points the rules would award, without the clock', () => {
    const state = createTacticsState(config);
    const draft = stepDraft(state, startDraft(state, 0, true)!, 'left');
    const result = applyTacticsTurn(state, { ...draftTurn(draft), seconds: 30 });
    if (!result.ok) throw new Error(result.reason);
    const awards = draftAwards(tacticsPublicView(state), draft);
    awards[0] = awards[0]! - result.outcome.timePenalty + result.outcome.speedBonus;
    expect(awards).toEqual(result.outcome.awards);
  });

  it('carries a burn into the turn, its targets and a watcher\'s replayed draft', () => {
    const first = applyTacticsTurn(createTacticsState(config), { turn: 0, pick: 0, fromHold: false, path: [] });
    if (!first.ok) throw new Error(first.reason);
    const state = first.state;
    const building = startDraft(state, 0, false)!;
    expect(building.action).toBe('build');
    expect(draftBurnPreview(state, building)).toBeNull();
    expect(draftTurn(building)).not.toHaveProperty('burn');

    const burning = { ...building, action: 'burn' as const };
    const turn = draftTurn(burning);
    expect(turn.burn).toBe(true);
    const targets = draftBurnPreview(state, burning)!.targets;
    expect(targets.length).toBeGreaterThan(0);
    const result = applyTacticsTurn(state, turn);
    expect(result.ok && result.outcome.burned).toEqual(targets);
    expect(draftAwards(tacticsPublicView(state), burning)).toEqual(result.ok ? result.outcome.awards : []);
    expect(draftAlong(state, turn, 0)!.action).toBe('burn');
  });

  it('cycles Build, Blow and Burn, and carries a blow into the turn and a watcher\'s draft', () => {
    expect(['build', 'burn', 'blow'].map((action) => nextAction(action as 'build'))).toEqual(['blow', 'build', 'burn']);
    const state = createTacticsState(config);
    const blowing = { ...startDraft(state, 0, false)!, action: 'blow' as const };
    const turn = draftTurn(blowing);
    expect(turn).toMatchObject({ blow: true });
    expect(turn).not.toHaveProperty('burn');
    expect(draftAlong(state, turn, 0)!.action).toBe('blow');
    expect(draftBlowPreview(state, startDraft(state, 0, false)!)).toBeNull();
    expect(draftBurnPreview(state, blowing)).toBeNull();
  });

  it('previews the blocks a blow would shove, knock out and drop, where they stand now', () => {
    const base = createTacticsState(config);
    const empty = { ...base, market: ['O' as const, ...base.market.slice(1)] };
    const draft = { ...startDraft(empty, 0, false)!, action: 'blow' as const };
    const ghost = draftGhost(empty, draft);
    const left = Math.min(...ghost.map((cell) => cell.x));
    const right = Math.max(...ghost.map((cell) => cell.x));
    const grid = cloneGrid(empty.grid);
    const { height, width } = grid.dimensions;
    const put = (x: number, y: number) => { grid.cells[cellIndex(grid.dimensions, x, y)] = packCell(PIECE_CELL_VALUE.I, 2); };
    for (let x = 0; x < left; x++) put(x, height - 1);
    put(right + 1, height - 2);
    put(right + 1, height - 3);
    const state = { ...empty, grid };

    const preview = draftBlowPreview(state, draft)!;
    expect(preview.knocked).toEqual([{ x: 0, y: height - 1 }]);
    expect(preview.left).toEqual(Array.from({ length: left - 1 }, (_, i) => ({ x: i + 1, y: height - 1 })));
    expect(preview.right).toEqual([{ x: right + 1, y: height - 2 }]);
    // The pushed block drops off the ledge, and the one above it loses its support.
    const keys = (cells: readonly { x: number; y: number }[]) => cells.map(({ x, y }) => `${x},${y}`).sort();
    expect(keys(preview.falling)).toEqual(keys([{ x: right + 1, y: height - 2 }, { x: right + 1, y: height - 3 }]));

    const result = applyTacticsTurn(state, draftTurn(draft));
    if (!result.ok) throw new Error(result.reason);
    expect(result.outcome).toMatchObject({ blow: true, knocked: preview.knocked, pushed: preview.left.length + preview.right.length + 1 });
    const filled = (x: number, y: number) => result.state.grid.cells[cellIndex(grid.dimensions, x, y)] !== 0;
    expect([filled(right + 2, height - 1), filled(right + 1, height - 1)]).toEqual([true, true]);
    expect(right + 2).toBeLessThan(width);
  });

  it('previews the blocks a burn would drop, where they stand now', () => {
    const base = createTacticsState(config);
    const empty = { ...base, market: ['O' as const, ...base.market.slice(1)] };
    const draft = { ...startDraft(empty, 0, false)!, action: 'burn' as const };
    const column = Math.min(...draftGhost(empty, draft).map((cell) => cell.x)) - 1;
    const grid = cloneGrid(empty.grid);
    const { height } = grid.dimensions;
    for (let y = height - 5; y < height; y++) grid.cells[cellIndex(grid.dimensions, column, y)] = packCell(PIECE_CELL_VALUE.I, 2);
    const state = { ...empty, grid };

    const preview = draftBurnPreview(state, draft)!;
    expect(preview.targets).toEqual([{ x: column, y: height - 2 }, { x: column, y: height - 1 }]);
    expect(preview.falling).toEqual([5, 4, 3].map((up) => ({ x: column, y: height - up })));
    const result = applyTacticsTurn(state, draftTurn(draft));
    if (!result.ok) throw new Error(result.reason);
    const filled = (y: number) => result.state.grid.cells[cellIndex(grid.dimensions, column, y)] !== 0;
    expect([height - 5, height - 4, height - 3, height - 2, height - 1].map(filled)).toEqual([false, false, true, true, true]);
  });

  it('marks only the blocks of a piece left over empty space, not the one still resting on a block', () => {
    const base = createTacticsState(config);
    const empty = { ...base, market: ['O' as const, ...base.market.slice(1)] };
    const draft = { ...startDraft(empty, 0, false)!, action: 'burn' as const };
    const left = Math.min(...draftGhost(empty, draft).map((cell) => cell.x)) - 1;
    const grid = cloneGrid(empty.grid);
    const { height } = grid.dimensions;
    const put = (x: number, y: number, owner: number) => {
      grid.cells[cellIndex(grid.dimensions, x, y)] = packCell(PIECE_CELL_VALUE.J, owner);
    };
    put(left, height - 1, 2);
    put(left, height - 2, 2);
    put(left - 1, height - 1, 2);
    put(left - 2, height - 1, 2);
    put(left - 2, height - 2, 2);
    for (const x of [left - 2, left - 1, left]) put(x, height - 3, 1);
    const state = { ...empty, grid };

    const preview = draftBurnPreview(state, draft)!;
    const keys = (cells: readonly { x: number; y: number }[]) => cells.map(({ x, y }) => `${x},${y}`).sort();
    expect(keys(preview.falling)).toEqual(keys([{ x: left - 1, y: height - 3 }, { x: left, y: height - 3 }]));
    const result = applyTacticsTurn(state, draftTurn(draft));
    if (!result.ok) throw new Error(result.reason);
    const filledAt = (x: number, y: number) => result.state.grid.cells[cellIndex(grid.dimensions, x, y)] !== 0;
    expect([filledAt(left - 2, height - 3), filledAt(left - 1, height - 3), filledAt(left, height - 3)]).toEqual([true, false, false]);
    expect([filledAt(left - 1, height - 2), filledAt(left, height - 1)]).toEqual([true, true]);
  });
});

describe('Tactics playback', () => {
  const turns: TacticsTurn[] = [
    { turn: 0, pick: 0, fromHold: false, path: ['left', 'left'] },
    { turn: 1, pick: 0, fromHold: false, path: [] },
  ];

  it('pauses on each spawn, walks the path, then lands and moves to the next turn', () => {
    expect(nextPlayback(turns, { turn: 0, step: 0 }, false)).toEqual({ position: { turn: 0, step: 1 }, delay: PLAYBACK_SPAWN_MS });
    expect(nextPlayback(turns, { turn: 0, step: 1 }, false)).toEqual({ position: { turn: 0, step: 2 }, delay: cpuStepMs(2) });
    expect(nextPlayback(turns, { turn: 0, step: 2 }, false)).toEqual({ position: { turn: 1, step: 0 }, delay: PLAYBACK_LAND_MS });
    expect(nextPlayback(turns, { turn: 1, step: 0 }, false)).toEqual({ position: { turn: 2, step: 0 }, delay: PLAYBACK_SPAWN_MS });
    expect(nextPlayback(turns, { turn: 2, step: 0 }, false)).toBeNull();
  });

  it('jumps straight to each landing under reduced motion', () => {
    expect(nextPlayback(turns, { turn: 0, step: 0 }, true))
      .toEqual({ position: { turn: 1, step: 0 }, delay: PLAYBACK_SPAWN_MS + PLAYBACK_LAND_MS });
  });

  it('steps back to the start of the shown turn first, and clamps seeks', () => {
    expect(previousTurn({ turn: 1, step: 2 })).toEqual({ turn: 1, step: 0 });
    expect(previousTurn({ turn: 1, step: 0 })).toEqual({ turn: 0, step: 0 });
    expect(previousTurn({ turn: 0, step: 0 })).toEqual({ turn: 0, step: 0 });
    expect(seekTurn(turns, -3)).toEqual({ turn: 0, step: 0 });
    expect(seekTurn(turns, 9)).toEqual({ turn: 2, step: 0 });
  });
});

describe('Tactics controls', () => {
  it('sounds a landed piece like the real-time game', () => {
    const outcome = { clearedRows: [] as number[], perfectClear: false } as unknown as TacticsOutcome;
    expect(tacticsSound(outcome)).toBe('lock');
    expect(tacticsSound({ ...outcome, clearedRows: [38, 39] })).toBe('clear');
    expect(tacticsSound({ ...outcome, clearedRows: [36, 37, 38, 39] })).toBe('fourLineClear');
    expect(tacticsSound({ ...outcome, clearedRows: [39], perfectClear: true })).toBe('fourLineClear');
    expect(tacticsSound({ ...outcome, burn: true, burned: [{ x: 0, y: 39 }] })).toBe('cosmicImpact');
    expect(tacticsSound({ ...outcome, burn: true, clearedRows: [39] })).toBe('clear');
    expect(tacticsSound({ ...outcome, blow: true, pushed: 2 })).toBe('cosmicImpact');
    expect(tacticsSound({ ...outcome, blow: true, pushed: 0 })).toBe('lock');
  });

  it('announces a burn, its cost or opening bonus, before any clear it caused', () => {
    const seats = [{ name: 'Ann', color: '#fff', bot: false }, { name: 'Bo', color: '#fff', bot: false }];
    const outcome = {
      player: 1, clearedRows: [], perfectClear: false, overflow: false, timePenalty: 0, speedBonus: 0, heat: 0,
      awards: [0, -2], burn: true, burned: [{ x: 0, y: 39 }, { x: 1, y: 39 }], opened: 0,
    } as unknown as TacticsOutcome;
    expect(outcomeText(outcome, seats, 0)).toBe('Bo burned 2 blocks. Bo paid 2 to burn.');
    expect(outcomeText({ ...outcome, burned: [{ x: 0, y: 39 }] }, seats, 0)).toBe('Bo burned 1 block. Bo paid 2 to burn.');
    expect(outcomeText({ ...outcome, opened: 2, awards: [0, 5] }, seats, 0))
      .toBe('Bo burned 2 blocks. Bo opened a blocked column: +5.');
    expect(outcomeText({ ...outcome, clearedRows: [39], opened: 1, awards: [0, 8] }, seats, 0))
      .toBe('Bo burned 2 blocks. Bo opened a blocked column: +5. Bo cleared lines for +8.');
    expect(outcomeText({ ...outcome, burn: false, burned: [] }, seats, 0)).toBe('');
    expect(outcomeText({ ...outcome, burn: false, burned: [], blow: true, pushed: 3, blowBonus: 5, awards: [0, 5] }, seats, 0))
      .toBe('Bo blew 3 blocks aside. Bo blew holes open: +5.');
  });

  it('announces a won pot and the hole tax after the placement', () => {
    const seats = [{ name: 'Ann', color: '#fff', bot: false }, { name: 'Bo', color: '#fff', bot: false }];
    const outcome = {
      player: 0, clearedRows: [39], perfectClear: false, overflow: false, timePenalty: 0, speedBonus: 0, heat: 0,
      awards: [17, 0], burn: false, burned: [], potWon: 12, newHoles: 1, holeTax: 1,
    } as unknown as TacticsOutcome;
    expect(outcomeText(outcome, seats, 0))
      .toBe('Ann cleared lines for +17. Ann took the pot: +12. Ann paid 1 for covered holes.');
    expect(outcomeText({ ...outcome, clearedRows: [], awards: [-1, 0], potWon: 0 }, seats, 0))
      .toBe('Ann paid 1 for covered holes.');
  });

  it('switches the action from B', () => {
    expect(keyCommand(bindingsFromSettings(DEFAULT_INPUT_SETTINGS, 0), 'KeyB')).toBe('action');
  });

  it('lists in Settings exactly the fixed keys and buttons the table answers to', () => {
    const bindings = bindingsFromSettings(DEFAULT_INPUT_SETTINGS, 0);
    const expected = { action: ['action'], market: ['pick0', 'pick1', 'nextPick'] } as const;
    for (const control of TACTICS_FIXED_CONTROLS) {
      const commands = [
        ...control.keys.map((code) => keyCommand(bindings, code)),
        ...control.pads.map((raw) => padCommand(DEFAULT_PAD_LAYOUT, padCode(0, raw))),
      ];
      expect(new Set(commands)).toEqual(new Set(expected[control.id]));
    }
  });
  it('maps seat one\'s keys, with 1 and 2 picking the playable market pieces', () => {
    const bindings = bindingsFromSettings(DEFAULT_INPUT_SETTINGS, 0);
    expect(keyCommand(bindings, 'Space')).toBe('drop');
    expect(keyCommand(bindings, 'ArrowLeft')).toBe('left');
    expect(['Digit1', 'Digit2', 'Numpad1', 'Numpad2'].map((code) => keyCommand(bindings, code)))
      .toEqual(['pick0', 'pick1', 'pick0', 'pick1']);
    for (const code of ['Digit3', 'Numpad3']) expect(keyCommand(bindings, code)).toBeNull();
    expect(keyCommand(bindings, 'Backspace')).toBeNull();
    expect(keyCommand(bindings, 'Escape')).toBe('menu');
    expect(keyCommand(bindings, 'KeyZ')).not.toBe('drop');
    expect(keyCommand(bindings, 'F13')).toBeNull();
  });

  it('answers any controller through the shared layout', () => {
    for (const pad of [0, 3]) {
      expect(padCommand(DEFAULT_PAD_LAYOUT, padCode(pad, padButtonRaw(PAD_BUTTON.dpadUp)))).toBe('drop');
      expect(padCommand(DEFAULT_PAD_LAYOUT, padCode(pad, padButtonRaw(PAD_BUTTON.leftBumper)))).toBe('hold');
      expect(padCommand(DEFAULT_PAD_LAYOUT, padCode(pad, padButtonRaw(PAD_BUTTON.menu)))).toBe('menu');
      expect(padCommand(DEFAULT_PAD_LAYOUT, padCode(pad, padButtonRaw(PAD_BUTTON.leftStick)))).toBeNull();
      // The left trigger switches between the two playable market pieces; the right one switches the action.
      expect(padCommand(DEFAULT_PAD_LAYOUT, padCode(pad, padButtonRaw(PAD_BUTTON.leftTrigger)))).toBe('nextPick');
      expect(padCommand(DEFAULT_PAD_LAYOUT, padCode(pad, padButtonRaw(PAD_BUTTON.rightTrigger)))).toBe('action');
    }
  });
});

describe('Tactics held controls', () => {
  function harness(settings: Partial<InputSettings> = {}) {
    let now = 0;
    const commands: string[] = [];
    const input = new TacticsControls({ ...DEFAULT_INPUT_SETTINGS, ...settings }, (command) => commands.push(command), () => now);
    const wait = (ticks: number) => {
      for (let i = 0; i < ticks; i++) {
        now += TICK_MS;
        input.advance();
      }
    };
    const pad = (index: number, buttons: number[], axes: number[] = [0, 0]): PadSnapshot => ({
      index, mapping: 'standard', axes,
      buttons: Array.from({ length: 17 }, (_, button) => ({ pressed: buttons.includes(button) })),
    });
    const idle = (ticks: number) => { now += ticks * TICK_MS; };
    return { input, commands, wait, pad, idle };
  }

  it('slides a held key with the saved auto shift delay and speed, like the other modes', () => {
    const { input, commands, wait } = harness({ dasTicks: 9, arrTicks: 5 });
    expect(input.press('ArrowLeft')).toBe(true);
    expect(commands).toEqual(['left']);
    wait(8);
    expect(commands).toEqual(['left']);
    wait(1);
    expect(commands).toEqual(['left', 'left']);
    wait(10);
    expect(commands).toEqual(['left', 'left', 'left', 'left']);
    input.release('ArrowLeft');
    wait(30);
    expect(commands).toHaveLength(4);
  });

  it('moves once per press when Hold to slide is off', () => {
    const { input, commands, wait } = harness({ autoShift: false });
    input.press('ArrowRight');
    wait(60);
    expect(commands).toEqual(['right']);
  });

  it('never credits idle time to the first press, and only asks for frames while something is held', () => {
    const { input, commands, wait, idle } = harness({ dasTicks: 9, arrTicks: 5 });
    expect(input.holding).toBe(false);
    idle(600);
    input.press('ArrowLeft');
    expect(input.holding).toBe(true);
    wait(8);
    expect(commands).toEqual(['left']);
    input.release('ArrowLeft');
    expect(input.holding).toBe(false);
  });

  it('steps at most one row a tick whatever the soft drop speed', () => {
    const { input, commands, wait } = harness({ softDropMultiplier: 1_000 });
    input.press('ArrowDown');
    wait(3);
    expect(commands).toEqual(['down', 'down', 'down', 'down']);
  });

  it('keeps stepping down at the level-one soft drop speed while Down is held', () => {
    const { input, commands, wait } = harness({ softDropMultiplier: 20 });
    input.press('ArrowDown');
    expect(commands).toEqual(['down']);
    wait(softDropTicks(1, 20) * 4);
    expect(commands).toEqual(['down', 'down', 'down', 'down', 'down']);
    input.release('ArrowDown');
    wait(30);
    expect(commands).toHaveLength(5);
  });

  it('stops every held repeat at a new turn', () => {
    const { input, commands, wait } = harness();
    input.press('ArrowLeft');
    input.press('ArrowDown');
    input.beginTurn();
    commands.length = 0;
    wait(60);
    expect(commands).toEqual([]);
  });

  it('opens the menu from the pause binding', () => {
    const { input, commands } = harness();
    expect(input.press('Escape')).toBe(true);
    expect(commands).toEqual(['menu']);
  });

  it('lets any controller steer as Player 1, with the stick waiting for centre like the other modes', () => {
    const { input, pad } = harness();
    const second = pad(1, [PAD_BUTTON.dpadLeft]);
    const codes = new Set([padCode(1, padButtonRaw(PAD_BUTTON.dpadLeft))]);
    expect([...input.filterPads([null, second], codes)]).toEqual([padCode(0, padButtonRaw(PAD_BUTTON.dpadLeft))]);
    const pushed = pad(1, [], [-0.9, 0]);
    const stick = new Set([padCode(1, 'left')]);
    input.beginTurn();
    expect([...input.filterPads([null, pushed], stick)]).toEqual([]);
    expect([...input.filterPads([null, pad(1, [])], new Set())]).toEqual([]);
    expect([...input.filterPads([null, pushed], stick)]).toEqual([padCode(0, 'left')]);
  });
});

describe('Tactics opening seat', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const drawing = (values: number[]) => {
    let next = 0;
    vi.stubGlobal('crypto', {
      getRandomValues: (array: Uint32Array) => { array[0] = values[next++ % values.length]!; return array; },
    });
  };

  it('can hand the first turn to any seat, never only P1', () => {
    for (const players of [2, 3, 4, 5]) {
      drawing(Array.from({ length: 12 }, (_, index) => index));
      const seats = new Set(Array.from({ length: 12 }, () => randomFirstPlayer(players)));
      expect([...seats].sort()).toEqual(Array.from({ length: players }, (_, seat) => seat));
    }
  });

  it('stays in range for the largest drawn value', () => {
    drawing([0xffffffff]);
    for (const players of [2, 3, 4, 5]) {
      const seat = randomFirstPlayer(players);
      expect(seat).toBe(0xffffffff % players);
      expect(() => createTacticsState({ ...config, players, firstPlayer: seat })).not.toThrow();
    }
  });
});

describe('Tactics device save', () => {
  const store = new Map<string, string>();
  const stubStorage = () => vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  });
  afterEach(() => { store.clear(); vi.unstubAllGlobals(); });

  const game = (): TacticsLocalGame => ({
    config, bots: [null, 'easy'], turns: [{ turn: 0, pick: 0, fromHold: false, path: ['left'], seconds: 3 }],
  });

  it('resumes a game opened by a drawn seat with that seat still first', () => {
    stubStorage();
    const drawn = { ...game(), config: { ...config, firstPlayer: 1 } };
    saveTacticsGame(drawn);
    const loaded = loadTacticsGame()!;
    expect(loaded).toEqual(drawn);
    expect(tacticsCurrentPlayer(replayTactics(loaded.config, loaded.turns))).toBe(0);
  });

  it('round-trips an unfinished game under its own key without touching settings', () => {
    stubStorage();
    store.set('neonfall.v1', '{"settings":true}');
    saveTacticsGame(game());
    expect(loadTacticsGame()).toEqual(game());
    expect(store.get('neonfall.v1')).toBe('{"settings":true}');
    clearTacticsGame();
    expect(loadTacticsGame()).toBeNull();
    expect(store.get('neonfall.v1')).toBe('{"settings":true}');
  });

  it('round-trips projected games with configured CPUs', () => {
    stubStorage();
    const projected = { ...game(), config: { ...game().config, blockGeometry: 'projected3d' as const } };
    saveTacticsGame(projected);
    expect(loadTacticsGame()).toEqual(projected);
  });

  it('keeps the Advanced choice, and reads older saves without it as standard play', () => {
    stubStorage();
    saveTacticsGame({ ...game(), advanced: true });
    expect(loadTacticsGame()?.advanced).toBe(true);
    saveTacticsGame(game());
    expect(loadTacticsGame()).not.toHaveProperty('advanced');
  });

  it.each([
    ['a malformed Advanced flag', { ...game(), advanced: 'yes' }],
    ['unparseable text', 'nope'],
    ['a bot list of the wrong length', { ...game(), bots: [null] }],
    ['an unknown CPU tier', { ...game(), bots: [null, 'godlike'] }],
    ['an out-of-range player count', { ...game(), config: { ...config, players: 9 }, bots: Array(9).fill(null) }],
    ['a bad rotation mode', { ...game(), config: { ...config, rotationMode: 'sideways' } }],
    ['an out-of-range first player', { ...game(), config: { ...config, firstPlayer: 2 } }],
    ['an illegal turn', { ...game(), turns: [{ turn: 0, pick: 9, fromHold: false, path: [] }] }],
    ['a finished game', { ...game(), turns: Array.from({ length: 8 }, (_, turn) => ({ turn, pick: 0, fromHold: false, path: [] })) }],
  ])('discards %s', (_, value) => {
    stubStorage();
    store.set('neonfall.tactics.local', typeof value === 'string' ? value : JSON.stringify(value));
    expect(loadTacticsGame()).toBeNull();
  });

  it('keeps playing when storage is unavailable', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('full'); },
      removeItem: () => { throw new Error('denied'); },
    });
    expect(() => saveTacticsGame(game())).not.toThrow();
    expect(loadTacticsGame()).toBeNull();
    expect(() => clearTacticsGame()).not.toThrow();
  });
});
