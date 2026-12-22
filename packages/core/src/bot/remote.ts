import { collides } from '../engine/board';
import type { PlayerId } from '../engine/types';
import type { BotDifficulty } from '../engine/bots';
import { createRng, type Rng } from '../engine/rng';
import type { RotationMode } from '../engine/types';
import type { MatchConfig, MatchSnapshot } from '../game/Match';
import { activePoseOf, botTilts, ghostCells, gridOf, isPlacement, laneBlocked } from './HeuristicBot';
import type { Placement, PlacementStep } from './placement';
import { botProfile, type BotProfile } from './profiles';
import { choosePlacement, overlapWith } from './search';
import type { BotPlanner, BotView } from './types';

/**
 * Online CPU seats split their work: a player's browser runs the expensive placement search
 * and sends only its answer, while the shard keeps the cheap per-tick steering, with every
 * difficulty's reaction delay, press interval and closed-loop correction intact.
 */
export interface RemoteBotPlan {
  /** The pilot's `piecesPlaced` when planned, so a plan never steers a later piece. */
  generation: number;
  placement: RemotePlacement;
}

/** A placement as it travels over the wire. */
export type RemotePlacement = Omit<Placement, 'path'> & { path?: PlacementStep[] };

/** Spawn-to-landing paths are a few dozen steps; anything longer is not a real plan. */
export const REMOTE_PLAN_MAX_PATH = 256;

export function isRemoteBotPlan(value: unknown): value is RemoteBotPlan {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const plan = value as Record<string, unknown>;
  return Object.keys(plan).length === 2 && Number.isSafeInteger(plan.generation) &&
    (plan.generation as number) >= 0 && (plan.generation as number) <= 10_000_000 &&
    isPlacement(plan.placement, REMOTE_PLAN_MAX_PATH);
}

/**
 * The shard's latest plan per CPU seat. A plan only applies to the piece it was made for:
 * a different piece count, piece type, or a hold that is no longer allowed means "keep waiting".
 */
export class RemotePlanBook {
  private readonly plans = new Map<PlayerId, RemoteBotPlan>();

  accept(playerId: PlayerId, plan: RemoteBotPlan): void {
    this.plans.set(playerId, structuredClone(plan));
  }

  clear(): void {
    this.plans.clear();
  }

  planner(playerId: PlayerId): BotPlanner {
    return (view) => {
      const plan = this.plans.get(playerId);
      const active = view.pilot.active;
      if (!plan || !active || plan.generation !== view.pilot.stats.piecesPlaced) return null;
      // A hold placement names the piece coming out of hold, so it applies while hold is still free.
      const applies = plan.placement.fromHold ? !view.pilot.holdLocked : plan.placement.type === active.type;
      return applies && fitsBoard(plan.placement, view) ? structuredClone(plan.placement) : null;
    };
  }
}

/**
 * A plan searched a few frames ago can be overtaken: the stack changed under it, so it no longer
 * fits or no longer rests where planned. Steering into it then leaves a hole, so the shard waits
 * for the fresh plan the runner is already making. Another pilot's moving ghost is left to the
 * steering's own yield, which already waits for that piece to land.
 */
function fitsBoard(placement: Placement, view: BotView): boolean {
  const active = view.pilot.active;
  // Only projected play has facings to turn to; a 2D match never steers through depth.
  if (placement.orientation !== undefined && active?.projectedOrientation === undefined) return false;
  const grid = gridOf(view.board);
  const orientation = placement.orientation ?? active?.projectedOrientation;
  if (collides(grid, placement.type, placement.rotation, placement.x, placement.y, orientation)) return false;
  return collides(grid, placement.type, placement.rotation, placement.x, placement.y + 1, orientation);
}

export interface SeatPlannerContext {
  readonly difficulty: BotDifficulty;
  readonly rotationMode?: RotationMode;
  /** Local randomness; online CPU tie-breaks need not match any other device. */
  readonly rng: Rng;
}

/**
 * Runs in the bot runner's browser for one CPU seat. It re-plans on the same events that make a
 * HeuristicBot re-aim (a new piece, the stack or goal changing under a tracked plan, another pilot's
 * ghost taking the spot, the target becoming unreachable) and returns a plan only when it changed.
 */
export class SeatPlanner {
  private readonly context: SeatPlannerContext;
  private profile: BotProfile | null = null;
  private key = '';
  private target: Placement | null = null;
  private plannedCells: Uint8Array | null = null;
  private plannedArchitect: { current: string; progress: number; completed: number } | null = null;
  private contactTick: number | null = null;
  private sent = '';

  constructor(context: SeatPlannerContext) {
    this.context = context;
  }

  observe(view: BotView): RemoteBotPlan | null {
    const pilot = view.pilot;
    const active = pilot.active;
    if (view.board.status !== 'playing' || !active) {
      this.key = '';
      this.target = null;
      return null;
    }
    if (view.board.clearDelay > 0) return null;

    const generation = pilot.stats.piecesPlaced;
    const key = `${generation}:${active.type}:${pilot.holdLocked ? 1 : 0}`;
    if (key !== this.key) {
      this.key = key;
      this.target = null;
      this.contactTick = null;
    }
    const grid = gridOf(view.board);
    if (this.contactTick === null &&
      collides(grid, active.type, active.rotation, active.x, active.y + 1, active.projectedOrientation)) {
      this.contactTick = view.tick;
    }

    const profile = this.profileFor(view);
    const ghosts = ghostCells(view);
    if (this.target && !this.mustReplan(view, profile, ghosts)) return null;

    const preview = pilot.next.map((entry) => entry.type);
    const tilt = botTilts(this.context.difficulty, active.projectedOrientation);
    this.target = choosePlacement({
      rotationMode: this.context.rotationMode ?? 'srs',
      ...(tilt ? { tilt } : {}),
      cells: view.board.cells,
      dimensions: view.board.dimensions,
      activeType: active.type,
      activePose: activePoseOf(active, tilt),
      // The shard is a few ticks ahead by the time this plan arrives; count that against the lock.
      elapsedLockTicks: this.contactTick === null ? 0 : view.tick - this.contactTick + 1,
      holdCandidate: pilot.holdLocked ? null : (pilot.hold ?? preview[0] ?? null),
      holdEmpty: pilot.hold === null,
      holdLocked: pilot.holdLocked,
      preview,
      lane: pilot.lane,
      laneCount: view.board.pilots.length,
      ghosts,
      profile,
      ...(view.gameMode === 'architect' && view.board.architect ? { architect: view.board.architect } : {}),
    }, this.context.rng);
    this.remember(view);
    if (!this.target) return null;

    const { path, ...rest } = this.target;
    const plan: RemoteBotPlan = { generation, placement: { ...rest, ...(path ? { path: structuredClone([...path]) } : {}) } };
    const signature = JSON.stringify(plan);
    if (signature === this.sent) return null;
    this.sent = signature;
    return plan;
  }

  private mustReplan(view: BotView, profile: BotProfile, ghosts: ReadonlySet<number>): boolean {
    const target = this.target as Placement;
    const active = view.pilot.active as NonNullable<typeof view.pilot.active>;
    const grid = gridOf(view.board);
    const stackChanged = this.plannedCells !== null && (
      this.plannedCells.length !== view.board.cells.length ||
      this.plannedCells.some((cell, index) => (cell !== 0) !== (view.board.cells[index] !== 0))
    );
    const goal = view.board.architect;
    const goalChanged = this.plannedArchitect !== null && goal !== undefined && (
      goal.current !== this.plannedArchitect.current || goal.progress !== this.plannedArchitect.progress ||
      goal.completed !== this.plannedArchitect.completed
    );
    const taken = profile.avoidGhosts && overlapWith(target, view.board.dimensions.width, ghosts) > 0;
    const landingBlocked = collides(grid, target.type, target.rotation, target.x, target.y,
      target.orientation ?? active.projectedOrientation);
    const laneClosed = !target.path && !target.fromHold && laneBlocked(grid, active, target, this.context.rotationMode);
    return stackChanged || goalChanged || taken || landingBlocked || laneClosed;
  }

  private remember(view: BotView): void {
    const goal = view.board.architect;
    this.plannedArchitect = goal ? { current: goal.current, progress: goal.progress, completed: goal.completed } : null;
    if (view.gameMode === 'cosmic' || view.gameMode === 'architect' || view.board.pilots.length > 1 || this.target?.path) {
      this.plannedCells = Uint8Array.from(view.board.cells);
    } else this.plannedCells = null;
  }

  private profileFor(view: BotView): BotProfile {
    this.profile ??= botProfile(this.context.difficulty, view.matchMode, view.gameMode);
    return this.profile;
  }
}

/** One CPU seat a browser plans for: configured bots at their difficulty, stand-ins at Normal. */
export interface RemoteBotSeat {
  playerId: PlayerId;
  difficulty: BotDifficulty;
}

/**
 * The bot runner's side: one `SeatPlanner` per assigned seat, fed every snapshot it receives.
 * Seats that stay assigned keep their planner, so a reassignment never re-sends a settled plan.
 */
export class RemoteBotRunner {
  private readonly config: Pick<MatchConfig, 'boards'>;
  private readonly random: () => number;
  private planners = new Map<PlayerId, { difficulty: BotDifficulty; planner: SeatPlanner }>();

  constructor(config: Pick<MatchConfig, 'boards'>, random: () => number) {
    this.config = config;
    this.random = random;
  }

  get seats(): RemoteBotSeat[] {
    return [...this.planners].map(([playerId, { difficulty }]) => ({ playerId, difficulty }));
  }

  assign(seats: readonly RemoteBotSeat[]): void {
    const players = new Map(this.config.boards.flatMap((board) => board.players).map((player) => [player.id, player]));
    const next = new Map<PlayerId, { difficulty: BotDifficulty; planner: SeatPlanner }>();
    for (const seat of seats) {
      const player = players.get(seat.playerId);
      if (!player) continue;
      const kept = this.planners.get(seat.playerId);
      next.set(seat.playerId, kept?.difficulty === seat.difficulty ? kept : {
        difficulty: seat.difficulty,
        planner: new SeatPlanner({
          difficulty: seat.difficulty,
          rotationMode: player.config?.rotationMode ?? 'srs',
          rng: createRng(Math.floor(this.random() * 0x100000000) >>> 0),
        }),
      });
    }
    this.planners = next;
  }

  observe(snapshot: MatchSnapshot): Array<{ playerId: PlayerId; plan: RemoteBotPlan }> {
    if (this.planners.size === 0 || snapshot.finished) return [];
    const plans: Array<{ playerId: PlayerId; plan: RemoteBotPlan }> = [];
    for (const board of snapshot.boards) {
      const opponents = snapshot.boards.filter((other) => other !== board);
      for (const pilot of board.pilots) {
        const seat = this.planners.get(pilot.playerId);
        if (!seat) continue;
        const plan = seat.planner.observe({
          tick: snapshot.tick, matchMode: snapshot.matchMode, gameMode: snapshot.gameMode, board, pilot, opponents,
        });
        if (plan) plans.push({ playerId: pilot.playerId, plan });
      }
    }
    return plans;
  }
}
