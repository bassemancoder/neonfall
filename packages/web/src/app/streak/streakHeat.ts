/** 0 none, 1 warm, 2 hot, 3 on fire. */
export type StreakTier = 0 | 1 | 2 | 3;

export interface StreakStats {
  piecesPlaced: number;
  lines: number;
  combo: number;
  backToBack: boolean;
}

export interface StreakReading {
  heat: number;
  tier: StreakTier;
  previousTier: StreakTier;
}

// Initial playtest tuning, all in simulation time.
const TICKS_PER_SECOND = 60;
const SAMPLE_TICKS = 15;
const PIECE_WINDOW_TICKS = 8 * TICKS_PER_SECOND;
const LINE_WINDOW_TICKS = 15 * TICKS_PER_SECOND;
const WARMUP_TICKS = 10 * TICKS_PER_SECOND;
const IDLE_TICKS = 3 * TICKS_PER_SECOND;
const BASELINE_SECONDS = 45;
const RISE_SECONDS = 0.5;
const FALL_SECONDS = 3;
const MIN_PIECE_BASELINE = 0.4;
const MIN_LINE_BASELINE = 0.1;
const PIECE_SURGE = 0.4;
const LINE_SURGE = 0.6;
/** Absolute pace that counts as hot on its own, so a steady fast player is not judged only against themselves. */
const FAST_PIECES_FROM = 1;
const FAST_PIECES_SPAN = 2;
const FAST_LINES_FROM = 0.3;
const FAST_LINES_SPAN = 0.7;
const PIECE_WEIGHT = 0.5;
const LINE_WEIGHT = 0.35;
const COMBO_WEIGHT = 0.3;
const COMBO_CAP = 6;
const BACK_TO_BACK_WEIGHT = 0.15;
const TIER_UP: readonly number[] = [0.35, 0.6, 0.85];
const TIER_HYSTERESIS = 0.1;
const MAX_SAMPLES = Math.ceil(LINE_WINDOW_TICKS / SAMPLE_TICKS) + 2;

interface Sample { tick: number; pieces: number; lines: number }

interface BoardStreak {
  startTick: number;
  lastTick: number;
  lastPieceTick: number;
  pieces: number;
  samples: Sample[];
  pieceBaseline: number;
  lineBaseline: number;
  seeded: boolean;
  heat: number;
  tier: StreakTier;
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

function rate(samples: readonly Sample[], tick: number, value: (sample: Sample) => number, current: number, window: number): number {
  const from = tick - window;
  const oldest = samples.find((sample) => sample.tick >= from);
  if (!oldest || tick - oldest.tick < TICKS_PER_SECOND) return 0;
  return (current - value(oldest)) / ((tick - oldest.tick) / TICKS_PER_SECOND);
}

function nextTier(tier: StreakTier, heat: number): StreakTier {
  let next = tier;
  while (next < 3 && heat >= TIER_UP[next]!) next = (next + 1) as StreakTier;
  while (next > 0 && heat < TIER_UP[next - 1]! - TIER_HYSTERESIS) next = (next - 1) as StreakTier;
  return next;
}

/** Cosmetic momentum per board: a surge over the player's own pace, or a fast pace outright. */
export class StreakTracker {
  private readonly boards = new Map<string, BoardStreak>();

  observe(boardId: string, tick: number, stats: StreakStats): StreakReading {
    let board = this.boards.get(boardId);
    if (!board || tick < board.lastTick) {
      board = {
        startTick: tick, lastTick: tick, lastPieceTick: tick, pieces: stats.piecesPlaced, samples: [],
        pieceBaseline: 0, lineBaseline: 0, seeded: false, heat: 0, tier: 0,
      };
      this.boards.set(boardId, board);
    }
    if (stats.piecesPlaced > board.pieces) board.lastPieceTick = tick;
    board.pieces = stats.piecesPlaced;

    const last = board.samples[board.samples.length - 1];
    if (!last || tick - last.tick >= SAMPLE_TICKS) {
      board.samples.push({ tick, pieces: stats.piecesPlaced, lines: stats.lines });
      if (board.samples.length > MAX_SAMPLES) board.samples.shift();
    }

    const seconds = (tick - board.lastTick) / TICKS_PER_SECOND;
    board.lastTick = tick;
    const pieceRate = rate(board.samples, tick, (sample) => sample.pieces, stats.piecesPlaced, PIECE_WINDOW_TICKS);
    const lineRate = rate(board.samples, tick, (sample) => sample.lines, stats.lines, LINE_WINDOW_TICKS);

    const pieceFast = clamp01((pieceRate - FAST_PIECES_FROM) / FAST_PIECES_SPAN);
    const lineFast = clamp01((lineRate - FAST_LINES_FROM) / FAST_LINES_SPAN);
    let target = PIECE_WEIGHT * pieceFast + LINE_WEIGHT * lineFast;
    if (tick - board.startTick >= WARMUP_TICKS) {
      if (!board.seeded) {
        board.pieceBaseline = pieceRate;
        board.lineBaseline = lineRate;
        board.seeded = true;
      } else if (seconds > 0) {
        const blend = 1 - Math.exp(-seconds / BASELINE_SECONDS);
        board.pieceBaseline += (pieceRate - board.pieceBaseline) * blend;
        board.lineBaseline += (lineRate - board.lineBaseline) * blend;
      }
      const pieceTrend = clamp01((pieceRate / Math.max(board.pieceBaseline, MIN_PIECE_BASELINE) - 1) / PIECE_SURGE);
      const lineTrend = clamp01((lineRate / Math.max(board.lineBaseline, MIN_LINE_BASELINE) - 1) / LINE_SURGE);
      target = PIECE_WEIGHT * Math.max(pieceTrend, pieceFast) + LINE_WEIGHT * Math.max(lineTrend, lineFast);
    }
    if (stats.combo > 0) target += COMBO_WEIGHT * Math.min(stats.combo, COMBO_CAP) / COMBO_CAP;
    if (stats.backToBack) target += BACK_TO_BACK_WEIGHT;
    if (tick - board.lastPieceTick >= IDLE_TICKS) target = 0;
    target = clamp01(target);

    if (seconds > 0) {
      const settle = target > board.heat ? RISE_SECONDS : FALL_SECONDS;
      board.heat += (target - board.heat) * (1 - Math.exp(-seconds / settle));
    }

    const previousTier = board.tier;
    board.tier = nextTier(board.tier, board.heat);
    return { heat: board.heat, tier: board.tier, previousTier };
  }

  heat(boardId: string): number {
    return this.boards.get(boardId)?.heat ?? 0;
  }

  tier(boardId: string): StreakTier {
    return this.boards.get(boardId)?.tier ?? 0;
  }

  /** A board that stopped playing goes cold at once; returns its tier before. */
  stop(boardId: string): StreakTier {
    const board = this.boards.get(boardId);
    if (!board) return 0;
    const tier = board.tier;
    board.heat = 0;
    board.tier = 0;
    return tier;
  }

  reset(): void {
    this.boards.clear();
  }
}
