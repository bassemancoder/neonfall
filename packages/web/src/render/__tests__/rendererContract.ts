import { describe, expect, it } from 'vitest';
import {
  createMatch,
  localPlayers,
  soloMatchConfig,
  teamWarMatchConfig,
  type MatchConfig,
} from '@neonfall/core/game';
import { EXTENDED_BOARD } from '@neonfall/core/engine/constants';
import { fxFromEvents, type FxEvent } from '../fx';
import type { BoardFrame, Renderer, RenderFrame } from '../Renderer';
import { NEON_THEME } from '../theme';

export interface RendererContractSetup {
  create: () => Renderer;
  createSurface: () => HTMLCanvasElement;
}

function frameFor(boards: BoardFrame[], focusLocal = false): RenderFrame {
  return {
    boards,
    alpha: 0,
    delta: 1 / 60,
    reducedMotion: false,
    backgroundPieces: true, backgroundCollisions: true,
    wellEffects: true,
    focusLocal,
    localPlayerId: null,
    identifying: [],
    attackMode: false,
    review: false,
  };
}

function boardsFrom(config: MatchConfig): BoardFrame[] {
  return createMatch(config)
    .snapshot()
    .boards.map((snapshot) => ({ snapshot, fx: [], rank: null }));
}

/** One board per player, which is the versus arrangement. */
function versusBoards(playerCount: number): BoardFrame[] {
  const players = localPlayers(playerCount);
  return boardsFrom({
    ...soloMatchConfig({ gameMode: 'marathon', seed: 1 }),
    matchMode: 'versus',
    boards: players.map((player, index) => ({
      boardId: `b${index + 1}`,
      players: [player],
    })),
  });
}

/** One shared board with several pilots, which is the coop arrangement. */
function coopBoards(pilotCount: number): BoardFrame[] {
  return boardsFrom({
    ...soloMatchConfig({ gameMode: 'marathon', seed: 1 }),
    matchMode: 'coop',
    boards: [
      {
        boardId: 'b1',
        players: localPlayers(pilotCount),
        dimensions: EXTENDED_BOARD,
        clearDelayTicks: 0,
      },
    ],
  });
}

function boardsMidGame(): BoardFrame[] {
  const match = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 }));
  match.advance();
  match.enqueue('p1', ['hardDrop']);
  const { snapshot, events } = match.advance();

  return snapshot.boards.map((board) => ({
    snapshot: board,
    fx: fxFromEvents(events.find((entry) => entry.boardId === board.boardId)?.events ?? []),
    rank: null,
  }));
}

/**
 * Every Renderer implementation must pass this suite. It is the mechanism that keeps
 * the interface backend-agnostic: a rule only Canvas can satisfy will fail here.
 */
export function describeRendererContract(label: string, setup: RendererContractSetup): void {
  describe(`Renderer contract: ${label}`, () => {
    const options = { theme: NEON_THEME };

    it('reports a name', () => {
      expect(setup.create().name).toBeTruthy();
    });

    it('renders after init without throwing', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);
      expect(() => renderer.render(frameFor(versusBoards(1)))).not.toThrow();
      renderer.dispose();
    });

    it('tolerates render being called before init', () => {
      const renderer = setup.create();
      expect(() => renderer.render(frameFor(versusBoards(1)))).not.toThrow();
    });

    it('tolerates resize being called before init', () => {
      const renderer = setup.create();
      expect(() => renderer.resize(320, 640, 2)).not.toThrow();
    });

    it('accepts resize at any time after init', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      expect(() => {
        renderer.resize(320, 640, 1);
        renderer.render(frameFor(versusBoards(1)));
        renderer.resize(800, 1200, 3);
        renderer.render(frameFor(versusBoards(1)));
      }).not.toThrow();
      renderer.dispose();
    });

    it('handles a board with no active piece', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);
      const boards = versusBoards(1);
      expect(boards[0]?.snapshot.pilots[0]?.active).toBeNull();
      expect(() => renderer.render(frameFor(boards))).not.toThrow();
      renderer.dispose();
    });

    it('handles a live board with effects', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 2);
      expect(() => renderer.render(frameFor(boardsMidGame()))).not.toThrow();
      renderer.dispose();
    });

    it('renders two and three versus boards side by side', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(1200, 800, 1);
      expect(() => {
        renderer.render(frameFor(versusBoards(2)));
        renderer.render(frameFor(versusBoards(3)));
        renderer.render(frameFor(versusBoards(4)));
      }).not.toThrow();
      renderer.dispose();
    });

    it('marks a board that is out while the others play on', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(1200, 800, 1);

      const boards = versusBoards(3);
      const knockedOut = boards[0] as BoardFrame;
      const finished = boards[1] as BoardFrame;
      boards[0] = {
        ...knockedOut,
        snapshot: { ...knockedOut.snapshot, status: 'gameOver', endReason: 'blockOut' },
        rank: 3,
      };
      boards[1] = {
        ...finished,
        snapshot: { ...finished.snapshot, status: 'gameOver', endReason: 'goalReached' },
        rank: 1,
      };

      expect(() => renderer.render(frameFor(boards))).not.toThrow();
      renderer.dispose();
    });

    it('renders a shared coop board with several pilots', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(900, 800, 1);
      expect(() => {
        renderer.render(frameFor(coopBoards(2)));
        renderer.render(frameFor(coopBoards(4)));
      }).not.toThrow();
      renderer.dispose();
    });

    it('renders and focuses either team on desktop and narrow surfaces', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      const match = createMatch(teamWarMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 4, playerOrder: [0, 2, 1, 3] }));
      match.advance();
      const boards = match.snapshot().boards.map((snapshot) => ({ snapshot, fx: [], rank: null }));
      for (const width of [320, 1440]) {
        renderer.resize(width, 900, 1);
        for (const localPlayerId of ['p1', 'p2', null]) {
          expect(() => renderer.render({ ...frameFor(boards, true), localPlayerId, attackMode: true })).not.toThrow();
        }
      }
      renderer.dispose();
    });

    it('adapts when the board arrangement changes between frames', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(900, 800, 1);
      expect(() => {
        renderer.render(frameFor(versusBoards(1)));
        renderer.render(frameFor(coopBoards(2)));
        renderer.render(frameFor(versusBoards(3)));
      }).not.toThrow();
      renderer.dispose();
    });

    it('tolerates a frame with no boards at all', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);
      expect(() => renderer.render(frameFor([]))).not.toThrow();
      renderer.dispose();
    });

    it('handles every effect kind', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);

      const fx: FxEvent[] = [
        { kind: 'shake', magnitude: 8, durationTicks: 10 },
        { kind: 'lineFlash', rows: [38, 39], intensity: 1.4 },
        { kind: 'burst', cells: [{ x: 4, y: 38 }], power: 0.6 },
        { kind: 'trail', cells: [{ x: 4, y: 38 }], distance: 12 },
        { kind: 'pulse', strength: 0.8 },
        { kind: 'levelSurge', level: 4 },
      ];

      const boards = versusBoards(1).map((board) => ({ ...board, fx }));
      expect(() => renderer.render(frameFor(boards))).not.toThrow();
      renderer.dispose();
    });

    it('respects the reduced-motion flag', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);
      const frame = { ...frameFor(versusBoards(1)), reducedMotion: true };
      expect(() => renderer.render(frame)).not.toThrow();
      renderer.dispose();
    });

    it('interpolates across the full alpha range', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);
      const boards = versusBoards(1);
      for (const alpha of [0, 0.5, 0.999, 1]) {
        expect(() => renderer.render({ ...frameFor(boards), alpha })).not.toThrow();
      }
      renderer.dispose();
    });

    it('is safe to dispose more than once', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      expect(() => {
        renderer.dispose();
        renderer.dispose();
      }).not.toThrow();
    });

    it('ignores rendering after dispose', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);
      renderer.dispose();
      expect(() => renderer.render(frameFor(versusBoards(1)))).not.toThrow();
    });

    it('can be initialised again after dispose', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.dispose();
      expect(() => {
        renderer.init(setup.createSurface(), options);
        renderer.resize(400, 800, 1);
        renderer.render(frameFor(versusBoards(1)));
        renderer.dispose();
      }).not.toThrow();
    });

    it('does not mutate the frame it is given', () => {
      const renderer = setup.create();
      renderer.init(setup.createSurface(), options);
      renderer.resize(400, 800, 1);

      const boards = versusBoards(1);
      const snapshot = boards[0]!.snapshot;
      const before = Array.from(snapshot.cells);
      const frame = frameFor(boards);
      renderer.render(frame);

      expect(Array.from(snapshot.cells)).toEqual(before);
      expect(frame.alpha).toBe(0);
      expect(frame.boards).toHaveLength(1);
      renderer.dispose();
    });
  });
}
