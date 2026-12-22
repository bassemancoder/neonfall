import type { BoardDimensions } from '../engine/constants';

export interface Features {
  /** How high up the well the piece came to rest. Lower is safer. */
  landingHeight: number;
  rowsCleared: number;
  rowTransitions: number;
  columnTransitions: number;
  holes: number;
  blocksAboveHoles: number;
  wellSums: number;
  /** Triangular depth of one open I-well, capped at four rows; zero on risky stacks. */
  fourLineWell: number;
  /** Tallest column, measured from the floor. */
  maxHeight: number;
  /** Rows by which the stack has climbed above the visible well. */
  overCeiling: number;
  /** Cells this placement would share with another pilot's ghost. Coop only. */
  overlap: number;
}

export interface BotWeights {
  landingHeight: number;
  rowsCleared: number;
  rowTransitions: number;
  columnTransitions: number;
  holes: number;
  blocksAboveHoles: number;
  wellSums: number;
  fourLineWell: number;
  /** Paid on top of rowsCleared when all four go at once. */
  fourLineClear: number;
  /** Paid per row the stack has climbed above the visible well. */
  ceiling: number;
  overlap: number;
}

export type SurfaceFeatures = Pick<
  Features,
  'rowTransitions' | 'columnTransitions' | 'holes' | 'blocksAboveHoles' | 'wellSums' | 'fourLineWell' | 'maxHeight'
>;

/**
 * Islam El-Ashi's feature set, plus guarded four-line preparation and a ceiling penalty.
 * Reads raw cells rather than a Grid, so a search can score thousands of candidates
 * out of a single scratch buffer.
 */
export function boardFeatures(cells: Uint8Array, dimensions: BoardDimensions): SurfaceFeatures {
  const { width, height } = dimensions;

  let first = 0;
  while (first < cells.length && cells[first] === 0) first++;
  const startY = Math.floor(first / width);

  let holes = 0;
  let blocksAboveHoles = 0;
  let columnTransitions = 0;
  let rowTransitions = 0;
  let wellSums = 0;
  let openWellDepth = 0;

  for (let column = 0; column < width; column++) {
    let covered = false;
    let filledBlocks = 0;
    let coveringBlocks = 0;
    let previous = false;
    let depth = 0;
    for (let row = startY; row < height; row++) {
      const index = row * width + column;
      const current = cells[index] !== 0;
      if (current) {
        covered = true;
        filledBlocks++;
      } else if (covered) {
        holes++;
        coveringBlocks = filledBlocks;
      }
      if (current !== previous) columnTransitions++;
      previous = current;

      if (current || (column > 0 && cells[index - 1] === 0) || (column < width - 1 && cells[index + 1] === 0)) {
        depth = 0;
        continue;
      }
      depth++;
      wellSums += depth;
      if (!covered) openWellDepth = Math.max(openWellDepth, Math.min(depth, 4));
    }
    blocksAboveHoles += coveringBlocks;
    if (!previous) columnTransitions++;
  }

  for (let row = startY; row < height; row++) {
    let previous = true;
    for (let column = 0; column < width; column++) {
      const current = cells[row * width + column] !== 0;
      if (current !== previous) rowTransitions++;
      previous = current;
    }
    if (!previous) rowTransitions++;
  }

  const maxHeight = height - startY;
  const fourLineWell = holes === 0 && maxHeight <= dimensions.visibleHeight / 2
    ? openWellDepth * (openWellDepth + 1) / 2
    : 0;
  return { rowTransitions, columnTransitions, holes, blocksAboveHoles, wellSums, fourLineWell, maxHeight };
}

export function scoreFeatures(features: Features, weights: BotWeights): number {
  return (
    weights.landingHeight * features.landingHeight +
    weights.rowsCleared * features.rowsCleared +
    weights.rowTransitions * features.rowTransitions +
    weights.columnTransitions * features.columnTransitions +
    weights.holes * features.holes +
    weights.blocksAboveHoles * features.blocksAboveHoles +
    weights.wellSums * features.wellSums +
    weights.fourLineWell * features.fourLineWell +
    weights.ceiling * features.overCeiling +
    weights.overlap * features.overlap +
    (features.rowsCleared === 4 ? weights.fourLineClear : 0)
  );
}
