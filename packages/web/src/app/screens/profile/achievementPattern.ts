/** Tetromino cells at rotation 0, as [x, y]. */
const SHAPES = [
  { color: '#22f0ff', cells: [[0, 1], [1, 1], [2, 1], [3, 1]] },
  { color: '#4b6bff', cells: [[0, 0], [0, 1], [1, 1], [2, 1]] },
  { color: '#ffb03a', cells: [[2, 0], [0, 1], [1, 1], [2, 1]] },
  { color: '#ffe94b', cells: [[0, 0], [1, 0], [0, 1], [1, 1]] },
  { color: '#47ff8f', cells: [[1, 0], [2, 0], [0, 1], [1, 1]] },
  { color: '#c04bff', cells: [[1, 0], [0, 1], [1, 1], [2, 1]] },
  { color: '#ff3b6b', cells: [[0, 0], [1, 0], [1, 1], [2, 1]] },
] as const;

/** The pattern grid, in cells; the card scales it to its own size. */
export const PATTERN_COLUMNS = 12;
export const PATTERN_ROWS = 16;
export const PATTERN_PIECES = 7;
const ATTEMPTS_PER_PIECE = 8;

export interface PatternCell {
  x: number;
  y: number;
  color: string;
}

/** FNV-1a, so a badge's id alone picks its pattern on every device. */
function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value;
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The scattered tetrominoes behind one achievement card. A pure function of the id, so every
 * player sees the same pattern for the same achievement; changing it changes everyone's cards.
 */
export function achievementPattern(id: string): PatternCell[] {
  const next = random(hash(id));
  const taken = new Set<string>();
  const cells: PatternCell[] = [];
  let placedPieces = 0;
  // Overlapping draws are redrawn, bounded so the loop always ends.
  for (let attempt = 0; attempt < PATTERN_PIECES * ATTEMPTS_PER_PIECE && placedPieces < PATTERN_PIECES; attempt++) {
    const shape = SHAPES[Math.floor(next() * SHAPES.length)]!;
    const turns = Math.floor(next() * 4);
    const left = Math.floor(next() * (PATTERN_COLUMNS - 3));
    const top = Math.floor(next() * (PATTERN_ROWS - 3));
    const placed = shape.cells.map(([x, y]) => {
      let cx: number = x;
      let cy: number = y;
      // A quarter turn within the piece's 4x4 box keeps every cell inside the grid.
      for (let turn = 0; turn < turns; turn++) [cx, cy] = [3 - cy, cx];
      return { x: left + cx, y: top + cy };
    });
    if (placed.some(({ x, y }) => taken.has(`${x},${y}`))) continue;
    placedPieces++;
    for (const { x, y } of placed) {
      taken.add(`${x},${y}`);
      cells.push({ x, y, color: shape.color });
    }
  }
  return cells;
}
