import { describe, expect, it } from 'vitest';
import { assertMatches } from '@neonfall/contract/testing';
import { createMatch, versusMatchConfig, type MatchSnapshot } from '../game';
import { isRemoteBotPlan, REMOTE_PLAN_MAX_PATH, RemotePlanBook, SeatPlanner, type RemoteBotPlan } from './remote';
import { createRng } from '../engine/rng';
import type { BotView } from './types';

function opening(blockGeometry: 'planar' | 'projected3d' = 'planar'): { snapshot: MatchSnapshot; view: BotView } {
  const match = createMatch(versusMatchConfig({
    gameMode: 'marathon', seed: 9, playerCount: 2, bots: [null, { difficulty: 'hard' }], blockGeometry,
  }));
  match.advance();
  const snapshot = match.snapshot();
  const board = snapshot.boards[1]!;
  return {
    snapshot,
    view: { tick: snapshot.tick, matchMode: snapshot.matchMode, gameMode: snapshot.gameMode, board, pilot: board.pilots[0]!, opponents: [snapshot.boards[0]!] },
  };
}

function plannedFor(view: BotView): RemoteBotPlan {
  const plan = new SeatPlanner({ difficulty: 'hard', rotationMode: 'srs', rng: createRng(1) }).observe(view);
  expect(plan).not.toBeNull();
  return plan!;
}

describe('remote CPU plans', () => {
  it('accepts a planner\'s own plan and rejects anything shaped otherwise', () => {
    const { view } = opening();
    const plan = plannedFor(view);
    expect(isRemoteBotPlan(JSON.parse(JSON.stringify(plan)))).toBe(true);
    expect(isRemoteBotPlan({ ...plan, extra: 1 })).toBe(false);
    expect(isRemoteBotPlan({ ...plan, generation: -1 })).toBe(false);
    expect(isRemoteBotPlan({ ...plan, generation: 1.5 })).toBe(false);
    expect(isRemoteBotPlan({ ...plan, placement: { ...plan.placement, rotation: 4 } })).toBe(false);
    expect(isRemoteBotPlan({ ...plan, placement: { ...plan.placement, path: Array(REMOTE_PLAN_MAX_PATH + 1).fill('left') } })).toBe(false);
    expect(isRemoteBotPlan(null)).toBe(false);
  });

  it('sends one plan per piece until the board changes under it', () => {
    const { view } = opening();
    const planner = new SeatPlanner({ difficulty: 'hard', rotationMode: 'srs', rng: createRng(1) });
    expect(planner.observe(view)).not.toBeNull();
    expect(planner.observe(view)).toBeNull();
    const next = { ...view, pilot: { ...view.pilot, stats: { ...view.pilot.stats, piecesPlaced: 1 } } };
    expect(planner.observe(next)?.generation).toBe(1);
  });

  it('steers only the piece a plan was made for, and only while it still rests on the stack', () => {
    const { view } = opening();
    const plan = plannedFor(view);
    const book = new RemotePlanBook();
    const planner = book.planner(view.pilot.playerId);
    expect(planner(view)).toBeNull();
    book.accept(view.pilot.playerId, plan);
    expect(planner(view)).toMatchObject({ type: plan.placement.type, x: plan.placement.x, y: plan.placement.y });

    expect(planner({ ...view, pilot: { ...view.pilot, stats: { ...view.pilot.stats, piecesPlaced: 1 } } })).toBeNull();
    book.accept(view.pilot.playerId, { ...plan, placement: { ...plan.placement, type: plan.placement.type === 'I' ? 'O' : 'I', fromHold: false } });
    expect(planner(view)).toBeNull();
    book.accept(view.pilot.playerId, { ...plan, placement: { ...plan.placement, y: plan.placement.y - 3 } });
    expect(planner(view)).toBeNull();
    book.accept(view.pilot.playerId, { ...plan, placement: { ...plan.placement, fromHold: true } });
    expect(planner({ ...view, pilot: { ...view.pilot, holdLocked: true } })).toBeNull();
    book.clear();
    expect(planner(view)).toBeNull();
  });

  it('plans projected facings above Easy and never steers a 2D piece through depth', () => {
    const { view } = opening('projected3d');
    const plan = plannedFor(view);
    expect(plan.placement.orientation).toBeTypeOf('number');
    expect(isRemoteBotPlan(JSON.parse(JSON.stringify(plan)))).toBe(true);
    assertMatches('ClientMessage', JSON.parse(JSON.stringify({
      type: 'botPlan', matchId: 'm1', playerId: view.pilot.playerId, plan,
    })));
    expect(isRemoteBotPlan({ ...plan, placement: { ...plan.placement, orientation: 24 } })).toBe(false);
    expect(isRemoteBotPlan({ ...plan, placement: { ...plan.placement, orientation: 1.5 } })).toBe(false);
    const easy = new SeatPlanner({ difficulty: 'easy', rotationMode: 'srs', rng: createRng(1) }).observe(view);
    expect(easy?.placement.orientation).toBeUndefined();

    const book = new RemotePlanBook();
    const planner = book.planner(view.pilot.playerId);
    book.accept(view.pilot.playerId, plan);
    expect(planner(view)).toMatchObject({ orientation: plan.placement.orientation });

    const flat = opening().view;
    const flatPlan = plannedFor(flat);
    book.accept(flat.pilot.playerId, { ...flatPlan, placement: { ...flatPlan.placement, orientation: 0 } });
    expect(planner(flat)).toBeNull();
  });
});
