import { STANDARD_BOARD, type BoardDimensions } from '@neonfall/core/engine/constants';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Each pilot gets their own hold and next panels, which coop needs. */
export interface PilotPanels {
  label: Rect;
  hold: Rect;
  next: Rect;
}

export interface BoardLayout {
  /** The slice of the surface this board occupies, in absolute coordinates. */
  viewport: Rect;
  dimensions: BoardDimensions;
  cell: number;
  previewCell: number;
  header: Rect;
  well: Rect;
  /** Incoming garbage meter, to the left of the well. Zero width when none can arrive. */
  garbage: Rect;
  pilots: PilotPanels[];
  nextCount: number;
  slotCells: number;
  slotGapCells: number;
  /** False on shrunken opponent boards, which omit hold and next previews. */
  chrome: boolean;
}

export interface MatchLayout {
  width: number;
  height: number;
  boards: BoardLayout[];
}

export interface BoardSpec {
  dimensions: BoardDimensions;
  pilotCount: number;
  /** Only modes that can send lines reserve room for the meter. */
  gutter?: boolean;
}

/** Baseline rows above the well for stats, player labels, and previews. */
const CHROME_ROWS = 4;
/** Baseline clearance below the well for combo and back-to-back feedback. */
const FOOTER_ROWS = 1;
const MIN_CELL = 4;
const SLOT_CELLS = 4;
const SLOT_GAP_CELLS = 0.5;
const SLOT_ROWS = 2;
const MIN_TOUCH_TARGET = 44;
export const MATCH_TOOLBAR_HEIGHT = 44;
export const MATCH_CLOCK_WIDTH = 96;
export const MATCH_MENU_WIDTH = 76;
export const MATCH_MENU_INSET = 12;
const STATS_HEIGHT = 32;
const MIN_LABEL_HEIGHT = 12;
const MIN_FEEDBACK_HEIGHT = 24;
/** Cells of width set aside for the incoming garbage meter. */
const GUTTER_CELLS = 1.4;
/** Share of the surface given to the rail of opponents when one board is focused. */
const RAIL_FRACTION = 0.26;

function offsetRect(rect: Rect, dx: number, dy: number): Rect {
  return { x: rect.x + dx, y: rect.y + dy, width: rect.width, height: rect.height };
}

const EMPTY_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };

function layoutBoard(
  viewport: Rect,
  spec: BoardSpec,
  nextCount: number,
  chrome = true,
  extraHeader = 0,
  minimumCell = MIN_CELL,
): BoardLayout {
  const { dimensions } = spec;
  const pilotCount = Math.max(1, spec.pilotCount);
  const chromeRows = chrome ? CHROME_ROWS : 0;
  const footerRows = chrome ? FOOTER_ROWS : 0;

  const usableWidth = Math.max(viewport.width, 1) * 0.94;
  const usableHeight = Math.max(viewport.height, 1);
  const gutterCells = spec.gutter ? GUTTER_CELLS : 0;

  const chromeFor = (candidateCell: number) => {
    const sectionWidth = candidateCell * dimensions.width / pilotCount;
    const maxPreviewFromSection =
      sectionWidth / (SLOT_CELLS + SLOT_CELLS * nextCount + SLOT_GAP_CELLS * (nextCount - 1) + 1);
    const previewCell = Math.max(pilotCount > 4 ? 1 : 3, Math.floor(Math.min(candidateCell * 0.55, maxPreviewFromSection)));
    const labelHeight = Math.max(MIN_LABEL_HEIGHT, previewCell);
    const panelHeight = chrome ? previewCell * SLOT_ROWS : 0;
    const panelGap = chrome ? Math.round(previewCell * 0.4) : 0;
    const minimumHeight = STATS_HEIGHT + labelHeight + panelHeight + panelGap;
    return {
      previewCell,
      labelHeight,
      panelHeight,
      panelGap,
      height: chrome
        ? Math.max(candidateCell * chromeRows, MATCH_TOOLBAR_HEIGHT + minimumHeight + extraHeader)
        : minimumHeight + extraHeader,
    };
  };

  let cell = Math.max(
    minimumCell,
    Math.floor(
      Math.min(
        usableWidth / (dimensions.width + gutterCells),
        usableHeight / (dimensions.visibleHeight + chromeRows + footerRows),
      ),
    ),
  );
  while (
    cell > minimumCell &&
    cell * dimensions.visibleHeight + (chrome ? Math.max(cell * footerRows, MIN_FEEDBACK_HEIGHT) : 0) + chromeFor(cell).height > usableHeight
  ) {
    cell--;
  }

  const wellWidth = cell * dimensions.width;
  const wellHeight = cell * dimensions.visibleHeight;
  const { previewCell, labelHeight, panelHeight, panelGap, height: chromeHeight } = chromeFor(cell);
  const footerHeight = chrome ? Math.max(cell * footerRows, MIN_FEEDBACK_HEIGHT) : 0;
  const gutterWidth = Math.round(cell * gutterCells);
  const offsetY = Math.max(
    0,
    Math.round((viewport.height - wellHeight - chromeHeight - footerHeight) / 2),
  );
  // The pair is centred together, so the well does not sit off to one side.
  const wellX = Math.round((viewport.width - wellWidth - gutterWidth) / 2) + gutterWidth;

  // Panels must fit beside each other when several pilots share one board.
  const sectionWidth = wellWidth / pilotCount;
  const panelY = offsetY + chromeHeight - panelHeight - panelGap;
  const holdWidth = previewCell * SLOT_CELLS;
  const nextWidth = Math.round(
    previewCell * (SLOT_CELLS * nextCount + SLOT_GAP_CELLS * Math.max(0, nextCount - 1)),
  );

  const pilots: PilotPanels[] = Array.from({ length: pilotCount }, (_, index) => {
    // Both panels derive from the same rounded bounds, so sections cannot overlap.
    const sectionLeft = Math.round(wellX + sectionWidth * index);
    const sectionRight = Math.round(wellX + sectionWidth * (index + 1));
    const label = {
      x: sectionLeft,
      y: panelY - labelHeight,
      width: sectionRight - sectionLeft,
      height: labelHeight,
    };
    if (!chrome) return { label, hold: EMPTY_RECT, next: EMPTY_RECT };

    return {
      label,
      hold: { x: sectionLeft, y: panelY, width: holdWidth, height: panelHeight },
      next: {
        x: sectionRight - nextWidth,
        y: panelY,
        width: nextWidth,
        height: panelHeight,
      },
    };
  });

  const base: BoardLayout = {
    viewport,
    dimensions,
    cell,
    previewCell,
    header: {
      x: wellX,
      y: panelY - labelHeight - STATS_HEIGHT,
      width: wellWidth,
      height: STATS_HEIGHT,
    },
    well: { x: wellX, y: offsetY + chromeHeight, width: wellWidth, height: wellHeight },
    garbage: gutterWidth
      ? { x: wellX - gutterWidth, y: offsetY + chromeHeight, width: cell, height: wellHeight }
      : EMPTY_RECT,
    pilots,
    nextCount,
    slotCells: SLOT_CELLS,
    slotGapCells: SLOT_GAP_CELLS,
    chrome,
  };

  return {
    ...base,
    header: offsetRect(base.header, viewport.x, viewport.y),
    well: offsetRect(base.well, viewport.x, viewport.y),
    garbage: offsetRect(base.garbage, viewport.x, viewport.y),
    pilots: base.pilots.map((panels) => ({
      label: offsetRect(panels.label, viewport.x, viewport.y),
      hold: offsetRect(panels.hold, viewport.x, viewport.y),
      next: offsetRect(panels.next, viewport.x, viewport.y),
    })),
  };
}

export function computeLayout(
  width: number,
  height: number,
  dimensions: BoardDimensions = STANDARD_BOARD,
  pilotCount = 1,
  nextCount = 2,
): BoardLayout {
  return layoutBoard({ x: 0, y: 0, width, height }, { dimensions, pilotCount }, nextCount);
}

/**
 * Splits the surface into one column per board. Boards may differ in width, so a coop
 * extended board and a standard board can coexist without special cases.
 *
 * With a focus index, the surface instead goes almost entirely to that board and the rest
 * shrink into a rail beside it. Two boards on a phone otherwise leave each one too narrow
 * to read, and the even split wastes the height as well, since the cell ends up bound by
 * width long before it runs out of vertical room.
 */
export function computeMatchLayout(
  width: number,
  height: number,
  specs: BoardSpec[],
  nextCount = 2,
  focusIndex: number | null = null,
): MatchLayout {
  const list = specs.length > 0 ? specs : [{ dimensions: STANDARD_BOARD, pilotCount: 1 }];
  const focused =
    focusIndex !== null && list.length > 1 && focusIndex >= 0 && focusIndex < list.length
      ? focusIndex
      : null;

  if (focused === null) {
    const columnWidth = Math.max(width, 1) / list.length;
    const boards = list.map((spec, index) =>
      layoutBoard({ x: columnWidth * index, y: 0, width: columnWidth, height }, spec, nextCount, true, list.length > 4 ? 38 : 0),
    );
    return { width, height, boards };
  }

  const railColumns = list.length > 4 && height < 600 ? Math.ceil((list.length - 1) / 2)
    : list.length > 5 ? Math.ceil((list.length - 1) / 3) : 1;
  const railWidth = Math.max(1, Math.round(Math.max(width, 1) * RAIL_FRACTION), railColumns > 1 ? railColumns * 72 : 0);
  const mainWidth = Math.max(1, Math.max(width, 1) - railWidth);
  const railTop = Math.min(MATCH_TOOLBAR_HEIGHT, Math.max(0, height));
  const railHeight = Math.max(height - railTop, 1) / Math.max(1, Math.ceil((list.length - 1) / railColumns));

  let railSlot = 0;
  const boards = list.map((spec, index) => {
    if (index === focused) {
      return layoutBoard({ x: 0, y: 0, width: mainWidth, height }, spec, nextCount, true, list.length > 4 ? 38 : 0);
    }

    const viewport = {
      x: mainWidth + (railSlot % railColumns) * railWidth / railColumns,
      y: railTop + railHeight * Math.floor(railSlot / railColumns),
      width: railWidth / railColumns,
      height: railHeight,
    };
    railSlot++;
    return layoutBoard(viewport, spec, nextCount, false, list.length > 4 ? 12 : 0, list.length > 4 ? 1 : MIN_CELL);
  });

  return { width, height, boards };
}

export interface ArchitectHeaderLayout {
  rect: Rect | null;
  kind: 'full' | 'dense' | 'stacked' | 'column' | 'inline' | null;
  /** A globally protected gap beside this well's header, outside its nominal lane. */
  sharedGap?: boolean;
  /** The painted statistics, inside the unchanged 32px header reservation. */
  stats: Rect;
  statsInset: number;
  scoreHeight: number;
  detailsHeight: number;
}

export function matchToolbarRects(width: number): { clock: Rect; menu: Rect } {
  return {
    clock: { x: (width - MATCH_CLOCK_WIDTH) / 2, y: 0, width: MATCH_CLOCK_WIDTH, height: MATCH_TOOLBAR_HEIGHT },
    menu: { x: width - MATCH_MENU_WIDTH - MATCH_MENU_INSET, y: 0, width: MATCH_MENU_WIDTH, height: MATCH_TOOLBAR_HEIGHT },
  };
}

/** Reuses header space without changing pits, identities or the 32px stats reservation. */
function localArchitectHeaderLayout(layout: MatchLayout, boardIndex: number): ArchitectHeaderLayout {
  const board = layout.boards[boardIndex];
  if (!board) return { rect: null, kind: null, stats: EMPTY_RECT, statsInset: 0, scoreHeight: 20, detailsHeight: 12 };
  const { viewport, header } = board;
  const place = (rect: Rect | null, kind: ArchitectHeaderLayout['kind'], statsInset = 0): ArchitectHeaderLayout => ({
    rect, kind, statsInset, scoreHeight: Math.max(10, 20 - statsInset),
    detailsHeight: header.height - statsInset - Math.max(10, 20 - statsInset),
    stats: { ...header, y: header.y + statsInset, height: header.height - statsInset },
  });
  const left = Math.ceil(viewport.x + 4);
  const right = Math.floor(viewport.x + viewport.width - 4);
  const top = viewport.y;
  const statsTop = header.y;
  const belowToolbar = Math.max(top, MATCH_TOOLBAR_HEIGHT);
  const width = Math.min(224, right - left, Math.max(64, header.width));
  const x = Math.max(left, Math.min(Math.round(header.x), right - width));
  if (statsTop - belowToolbar >= 38) {
    return place({ x, y: statsTop - 38, width, height: 36 }, width < 64 ? 'column' : 'full');
  }

  const { clock, menu } = matchToolbarRects(layout.width);
  // The first opponent can use the free toolbar portion above its lane.
  const toolbarTop = top <= MATCH_TOOLBAR_HEIGHT ? 0 : top;
  const slots: Rect[] = [
    { x: Math.max(8, left), y: toolbarTop, width: Math.min(right, clock.x - 4) - Math.max(8, left), height: Math.min(statsTop - 2, MATCH_TOOLBAR_HEIGHT) - toolbarTop },
    { x: Math.max(left, clock.x + clock.width + 4), y: toolbarTop, width: Math.min(right, menu.x - 4) - Math.max(left, clock.x + clock.width + 4), height: Math.min(statsTop - 2, MATCH_TOOLBAR_HEIGHT) - toolbarTop },
  ];
  // Focused opponents have no previews, but wide lanes can have spare space beside their stats.
  const sideTop = Math.max(belowToolbar, statsTop - 4);
  const sideHeight = header.y + header.height - sideTop;
  const laneLeft = board.garbage.width > 0 ? Math.min(header.x, board.garbage.x) : header.x;
  slots.push(
    { x: left, y: sideTop, width: Math.floor(laneLeft - 4) - left, height: sideHeight },
    { x: Math.ceil(header.x + header.width + 4), y: sideTop, width: right - Math.ceil(header.x + header.width + 4), height: sideHeight },
  );
  const full = slots.find((rect) => rect.width >= 64 && rect.height >= 36);
  if (full) return place({ ...full, width: Math.min(full.width, 224), height: 36 }, 'full');
  slots.unshift({ x, y: belowToolbar, width, height: statsTop - belowToolbar - 2 });
  const dense = slots.find((rect) => rect.width >= 96 && rect.height >= 24);
  if (dense) return place({ ...dense, width: Math.min(dense.width, 224), height: 24 }, 'dense');
  const stacked = slots.find((rect) => rect.width >= 50 && rect.height >= 24);
  if (stacked) return place({ ...stacked, width: Math.min(stacked.width, 224), height: 24 }, 'stacked');

  // At the minimum cell size, a preceding pit can extend into this lane's header.
  // Edge pockets still avoid that pit and gutter without reducing either.
  const edgeSlots = [
    { x: Math.ceil(viewport.x), y: sideTop, width: Math.floor(laneLeft) - Math.ceil(viewport.x), height: sideHeight },
    { x: Math.ceil(header.x + header.width), y: sideTop, width: Math.floor(viewport.x + viewport.width) - Math.ceil(header.x + header.width), height: sideHeight },
  ];
  const edge = edgeSlots.find((rect) => rect.width >= 50 && rect.height >= 24);
  if (edge) return place({ ...edge, width: Math.min(edge.width, 224), height: 24 }, 'stacked');
  const column = edgeSlots.find((rect) => rect.width >= 32 && board.well.y - rect.y >= 36);
  if (column) return place({ ...column, width: Math.min(column.width, 224), height: 36 }, 'column');

  const statsInset = Math.max(0, belowToolbar + 12 - statsTop);
  const inline = { x: left, y: belowToolbar, width: Math.min(224, right - left), height: 12 };
  const coversPit = layout.boards.some((other) => [other.well, other.garbage].some((rect) =>
    rect.width > 0 && rect.height > 0 && inline.x < rect.x + rect.width && rect.x < inline.x + inline.width &&
    inline.y < rect.y + rect.height && rect.y < inline.y + inline.height));
  if (right - left >= 64 && statsInset <= 12 && !coversPit) {
    return place(inline, 'inline', statsInset);
  }
  return place(null, null);
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function horizontalHeaderGaps(width: number, y: number, height: number, obstacles: readonly Rect[]): Array<{ left: number; right: number }> {
  const occupied = obstacles.filter((rect) => rect.width > 0 && rect.height > 0 &&
    rect.y < y + height && y < rect.y + rect.height).sort((a, b) => a.x - b.x);
  const gaps: Array<{ left: number; right: number }> = [];
  let left = 0;
  for (const rect of occupied) {
    const right = Math.max(0, Math.min(width, rect.x));
    if (right > left) gaps.push({ left, right });
    left = Math.max(left, Math.min(width, rect.x + rect.width));
  }
  if (left < width) gaps.push({ left, right: width });
  return gaps;
}

function architectSharedGap(layout: MatchLayout, board: BoardLayout, obstacles: readonly Rect[]): Pick<ArchitectHeaderLayout, 'rect' | 'kind'> | null {
  let best: { rect: Rect; kind: ArchitectHeaderLayout['kind']; distance: number } | null = null;
  const y = Math.max(MATCH_TOOLBAR_HEIGHT, board.viewport.y);
  const variants = [
    { kind: 'full', width: 64, height: 36 },
    { kind: 'stacked', width: 50, height: 24 },
    { kind: 'column', width: 32, height: 36 },
    { kind: 'inline', width: 64, height: 12 },
  ] as const;
  for (const variant of variants) {
    if (y + variant.height > Math.min(board.well.y, board.viewport.y + board.viewport.height, layout.height)) continue;
    for (const gap of horizontalHeaderGaps(layout.width, y, variant.height, obstacles)) {
      if (gap.right <= board.viewport.x || gap.left >= board.viewport.x + board.viewport.width) continue;
      const left = Math.ceil(gap.left + 2);
      const right = Math.floor(gap.right - 2);
      const width = Math.min(224, right - left);
      if (width < variant.width) continue;
      const x = Math.max(left, Math.min(board.header.x, right - width));
      const distance = Math.max(board.header.x - x - width, x - board.header.x - board.header.width, 0);
      if (!best || distance < best.distance) best = { rect: { x, y, width, height: variant.height }, kind: variant.kind, distance };
    }
  }
  return best ? { rect: best.rect, kind: best.kind } : null;
}

/** Plans all summaries together so borrowing inter-board whitespace cannot cover another well or summary. */
export function architectHeaderLayouts(layout: MatchLayout): ArchitectHeaderLayout[] {
  const headers = layout.boards.map((_, index) => localArchitectHeaderLayout(layout, index));
  const obstacles = [
    ...Object.values(matchToolbarRects(layout.width)),
    ...headers.map((header) => header.stats),
    ...layout.boards.flatMap((board) => [board.well, board.garbage,
      ...board.pilots.flatMap((pilot) => [pilot.label, pilot.hold, pilot.next])]),
  ];
  headers.forEach((header, index) => {
    const rect = header.rect;
    if (!rect) return;
    const viewport = layout.boards[index]!.viewport;
    if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > layout.width || rect.y + rect.height > layout.height ||
      (rect.y >= viewport.y && rect.y + rect.height > viewport.y + viewport.height) ||
      obstacles.some((obstacle) => rectsOverlap(rect, obstacle))) {
      headers[index] = { ...header, rect: null, kind: null };
    } else obstacles.push(rect);
  });
  headers.forEach((header, index) => {
    if (header.rect) return;
    const gap = architectSharedGap(layout, layout.boards[index]!, obstacles);
    if (!gap?.rect) return;
    headers[index] = { ...header, ...gap, sharedGap: true };
    obstacles.push(gap.rect);
  });
  return headers;
}

export function architectHeaderLayout(layout: MatchLayout, boardIndex: number): ArchitectHeaderLayout {
  return architectHeaderLayouts(layout)[boardIndex] ?? localArchitectHeaderLayout(layout, boardIndex);
}

/** Width of one column as drawn. Sideways dragging follows it so the piece tracks the finger. */
export function boardCellPixels(
  width: number,
  height: number,
  specs: BoardSpec[] = [{ dimensions: STANDARD_BOARD, pilotCount: 1 }],
  boardIndex = 0,
  focusIndex: number | null = null,
): number {
  const layout = computeMatchLayout(width, height, specs, 2, focusIndex);
  const board = layout.boards[Math.min(boardIndex, layout.boards.length - 1)] as BoardLayout;
  return board.cell;
}

/** Bottom edge of the well, so the HUD can sit under the board instead of over it. */
export function boardWellBottom(
  width: number,
  height: number,
  specs: BoardSpec[] = [{ dimensions: STANDARD_BOARD, pilotCount: 1 }],
  boardIndex = 0,
  focusIndex: number | null = null,
): number {
  const layout = computeMatchLayout(width, height, specs, 2, focusIndex);
  const board = layout.boards[Math.min(boardIndex, layout.boards.length - 1)] as BoardLayout;
  return board.well.y + board.well.height;
}

/** The drawn well, which pixel tests read so the surrounding chrome cannot answer for it. */
export function boardWellRect(
  width: number,
  height: number,
  specs: BoardSpec[] = [{ dimensions: STANDARD_BOARD, pilotCount: 1 }],
  boardIndex = 0,
  focusIndex: number | null = null,
): { x: number; y: number; width: number; height: number } {
  const layout = computeMatchLayout(width, height, specs, 2, focusIndex);
  const board = layout.boards[Math.min(boardIndex, layout.boards.length - 1)] as BoardLayout;
  return { ...board.well };
}

const SIDE_MARGIN = 8;

/** Empty column left of a board's well and garbage meter, as tall as the well. */
export function boardSideColumn(board: BoardLayout): Rect {
  const left = board.viewport.x + SIDE_MARGIN;
  const right = (board.garbage.width > 0 ? board.garbage.x : board.well.x) - SIDE_MARGIN;
  return { x: left, y: board.well.y, width: Math.max(0, right - left), height: board.well.height };
}

/**
 * Top of the hold and next panels, including room for their labels. The HUD is laid out in
 * CSS and would otherwise have no idea where the canvas puts them.
 */
export function boardChromeTop(
  width: number,
  height: number,
  specs: BoardSpec[] = [{ dimensions: STANDARD_BOARD, pilotCount: 1 }],
  boardIndex = 0,
  focusIndex: number | null = null,
): number {
  const layout = computeMatchLayout(width, height, specs, 2, focusIndex);
  const board = layout.boards[Math.min(boardIndex, layout.boards.length - 1)] as BoardLayout;
  if (!board.chrome) return board.well.y;

  const panels = board.pilots[0] as PilotPanels;
  return panels.label.y;
}

/**
 * The hold panel doubles as a button, so its hit area is padded out to a finger-sized
 * box and includes the label above it.
 */
export function holdHitArea(
  width: number,
  height: number,
  specs: BoardSpec[] = [{ dimensions: STANDARD_BOARD, pilotCount: 1 }],
  boardIndex = 0,
  pilotIndex = 0,
  focusIndex: number | null = null,
): Rect {
  const layout = computeMatchLayout(width, height, specs, 2, focusIndex);
  const board = layout.boards[Math.min(boardIndex, layout.boards.length - 1)] as BoardLayout;
  const panels = board.pilots[Math.min(pilotIndex, board.pilots.length - 1)] as PilotPanels;
  const hold = panels.hold;
  const labelHeight = hold.height * 0.5;

  const targetWidth = Math.max(hold.width, MIN_TOUCH_TARGET);
  const targetHeight = Math.max(hold.height + labelHeight, MIN_TOUCH_TARGET);

  return {
    x: hold.x - (targetWidth - hold.width) / 2,
    y: Math.min(
      hold.y - labelHeight - (targetHeight - hold.height - labelHeight) / 2,
      board.well.y - targetHeight,
    ),
    width: targetWidth,
    height: targetHeight,
  };
}
