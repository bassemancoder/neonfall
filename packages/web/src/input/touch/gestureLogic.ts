import type { InputAction } from '@neonfall/core/engine/actions';
import type { InputSettings } from '../settings';

export type GestureAxis = 'none' | 'x' | 'y';

/** Upward travel that counts as a flick beginning, in pixels. */
const RISE_COMMIT_PIXELS = 4;

/** How far past a cell boundary the finger must be before the piece will step back. */
const REVERSAL_CLEARANCE_PIXELS = 8;

export interface GestureState {
  active: boolean;
  /** Latest movement offsets, so a spawn never consumes the next frame to re-anchor. */
  lastX: number;
  lastY: number;
  movedCells: number;
  /** Rows already stepped down during the current downward stroke. */
  droppedRows: number;
  /** Set once a press has been interpreted as a drag, which rules out a tap. */
  gestured: boolean;
  /** The dominant axis, still provisional until a move or a deliberate upward stroke. */
  axis: GestureAxis;
  axisCommitted: boolean;
  /** Movement offset that the current axis lock is measured from. */
  anchorX: number;
  anchorY: number;
  /**
   * Where the gesture's vertical travel began. Held separate from anchorY because the
   * downward ratchet keeps moving that one, which would erase the upward distance a
   * hard drop flick is measured over.
   */
  flickAnchorY: number;
  /**
   * Where the current upward stroke began. A flick is judged against this rather than the
   * whole gesture, so a long sideways drag does not swamp the vertical travel that
   * follows it.
   */
  strokeX: number;
  strokeY: number;
  /** Which way the piece last stepped sideways, so a reversal can be held to account. */
  lastStepDir: number;
}

export interface GestureFrame {
  first: boolean;
  last: boolean;
  mx: number;
  my: number;
  /** Absolute vertical speed in pixels per millisecond. */
  vy: number;
  /** Vertical direction: -1 is upward. */
  dy: number;
  /** Number of fingers involved in this gesture. */
  touches: number;
  /** Where the press began, relative to the play surface. */
  x: number;
  y: number;
}

/** Screen-space box, in the same coordinates as the gesture's press position. */
export interface HitArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

function contains(area: HitArea, x: number, y: number): boolean {
  return x >= area.x && x <= area.x + area.width && y >= area.y && y <= area.y + area.height;
}

export function createGestureState(): GestureState {
  return {
    active: false,
    lastX: 0,
    lastY: 0,
    movedCells: 0,
    droppedRows: 0,
    gestured: false,
    axis: 'none',
    axisCommitted: false,
    anchorX: 0,
    anchorY: 0,
    flickAnchorY: 0,
    strokeX: 0,
    strokeY: 0,
    lastStepDir: 0,
  };
}

/**
 * Re-anchors a still-held finger when a piece spawns, so the new piece can choose an
 * axis without carrying movement from the previous one.
 */
export function rebaseGesture(state: GestureState): void {
  if (!state.active) return;

  state.axis = 'none';
  state.axisCommitted = false;
  state.movedCells = 0;
  state.droppedRows = 0;
  state.lastStepDir = 0;
  state.anchorX = state.lastX;
  state.anchorY = state.lastY;
  state.flickAnchorY = state.lastY;
  state.strokeX = state.lastX;
  state.strokeY = state.lastY;
}

/**
 * Pure translation of one pointer frame into engine actions. Kept out of the React
 * hook so the gesture rules can be tested without a DOM or a real pointer.
 *
 * `columnPixels` is the width of a column as drawn. Sideways dragging uses at least
 * `settings.dragCellPixels` per column to keep compact boards controllable. Downward
 * dragging keeps to the fixed setting.
 */
export function resolveGesture(
  state: GestureState,
  frame: GestureFrame,
  settings: InputSettings,
  holdArea: HitArea | null = null,
  columnPixels: number = settings.dragCellPixels,
  allowTilt = false,
): InputAction[] {
  const actions: InputAction[] = [];

  if (frame.first) {
    state.movedCells = 0;
    state.droppedRows = 0;
    state.gestured = false;
    state.axis = 'none';
    state.axisCommitted = false;
    state.anchorX = 0;
    state.anchorY = 0;
    state.flickAnchorY = 0;
    state.strokeX = 0;
    state.strokeY = 0;
    state.lastStepDir = 0;
  }

  const previousX = frame.first ? frame.mx : state.lastX;
  const previousY = frame.first ? frame.my : state.lastY;
  state.active = !frame.last;
  state.lastX = frame.mx;
  state.lastY = frame.my;

  // Two fingers never steer, lower or drop, so a swipe up cannot be mistaken for a hard drop.
  if (frame.touches >= 2) {
    if (!frame.last) return actions;
    const release = multiTouchReleaseAction(state, frame, settings, allowTilt);
    if (release) actions.push(release);
    return actions;
  }

  resolveGestureAxis(state, frame, settings);
  const steering = Math.abs(frame.mx - previousX) > Math.abs(frame.my - previousY);
  const rising = trackUpwardStroke(state, frame, previousX, previousY, steering);

  if (state.axis === 'y' && state.gestured && steering && !rising &&
      Math.abs(frame.mx - state.anchorX) >= settings.axisLockPixels) {
    state.axis = 'x';
    state.axisCommitted = true;
  }

  if (state.axis === 'x') resolveHorizontalDrag(state, frame, settings, columnPixels, rising, actions);
  if (state.axis === 'y') resolveVerticalDrag(state, frame, settings, steering, previousY, actions);
  if (frame.last) {
    const release = gestureReleaseAction(state, frame, settings, holdArea);
    if (release) actions.push(release);
  }
  return actions;
}

function multiTouchReleaseAction(
  state: GestureState,
  frame: GestureFrame,
  settings: InputSettings,
  allowTilt: boolean,
): InputAction | null {
  // A one-finger drag that picked up a second finger was still a drag.
  if (state.gestured) return null;
  const rise = state.flickAnchorY - frame.my;
  if (rise >= settings.hardDropPixels && rise > Math.abs(frame.mx)) return allowTilt ? 'tilt' : null;
  return Math.hypot(frame.mx, frame.my) <= settings.tapMaxPixels ? 'hold' : null;
}

function resolveGestureAxis(state: GestureState, frame: GestureFrame, settings: InputSettings): void {
  const relX = frame.mx - state.anchorX;
  const relY = frame.my - state.anchorY;

  // Correct a small initial wobble until the gesture actually starts doing something.
  if (!state.axisCommitted && Math.hypot(relX, relY) >= settings.axisLockPixels) {
    if (Math.abs(relX) > Math.abs(relY)) {
      state.axis = 'x';
    } else if (Math.abs(relY) > Math.abs(relX) || state.axis === 'none') {
      state.axis = 'y';
    }
  }

  // Upward swipes have no cell steps to commit them; protect their sideways arc too.
  if (state.axis === 'y' && state.flickAnchorY - frame.my >= settings.dragCellPixels) {
    state.axisCommitted = true;
  }
}

function trackUpwardStroke(
  state: GestureState,
  frame: GestureFrame,
  previousX: number,
  previousY: number,
  steering: boolean,
): boolean {
  const previousUpTravel = state.strokeY - previousY;
  const wasRising = previousUpTravel >= RISE_COMMIT_PIXELS &&
    previousUpTravel > Math.abs(previousX - state.strokeX);

  // Until a flick starts, follow sideways steering too: a reversal can cancel net
  // horizontal travel and otherwise turn a shallow upward drift into a false flick.
  if (frame.dy >= 0 || (steering && !wasRising)) {
    state.strokeX = frame.mx;
    state.strokeY = frame.my;
  }

  /*
   * A thumb flicking up pivots at the knuckle, so it arcs sideways as it rises. Left to
   * steer, that arc nudges the piece before the drop lands, putting it down somewhere the
   * player never aimed. Frames carry ten pixels of travel apiece, so this has to commit
   * within a pixel or two of the stroke starting to beat the drift; it is safe that low
   * only because it lasts just as long as the finger keeps rising.
   */
  const upTravel = state.strokeY - frame.my;
  return upTravel >= RISE_COMMIT_PIXELS && upTravel > Math.abs(frame.mx - state.strokeX);
}

function resolveHorizontalDrag(
  state: GestureState,
  frame: GestureFrame,
  settings: InputSettings,
  columnPixels: number,
  rising: boolean,
  actions: InputAction[],
): void {
  const cell = Math.max(columnPixels, settings.dragCellPixels);
  if (rising) {
    // Pin the mapping to where the piece already sits, so coming back down never jumps.
    state.anchorX = frame.mx - state.movedCells * cell;
    return;
  }

  const relX = frame.mx - state.anchorX;
  // Symmetric nearest-column snapping avoids a double-width dead zone around zero.
  const targetCells = Math.sign(relX) * Math.floor(Math.abs(relX) / cell + 0.5);
  const tapSized = !state.gestured && Math.hypot(frame.mx, frame.my) <= settings.tapMaxPixels;

  while (!tapSized && state.movedCells !== targetCells) {
    const direction = targetCells > state.movedCells ? 1 : -1;
    const next = state.movedCells + direction;

    /*
     * A finger resting on a cell boundary crosses it on a pixel of noise, and with
     * nothing to stop it the piece rattles between two columns. Reversing therefore
     * has to clear the boundary properly; carrying on in the same direction does not,
     * so a deliberate drag still follows the same spacing in either direction.
     */
    if (direction === -state.lastStepDir) {
      const edge = (state.movedCells + direction * 0.5) * cell;
      const clearance = Math.min(REVERSAL_CLEARANCE_PIXELS, cell * 0.25);
      if (Math.abs(relX - edge) < clearance) break;
    }

    actions.push(direction > 0 ? 'moveRight' : 'moveLeft');
    state.movedCells = next;
    state.lastStepDir = direction;
    state.gestured = true;
    state.axisCommitted = true;
  }
}

function resolveVerticalDrag(
  state: GestureState,
  frame: GestureFrame,
  settings: InputSettings,
  steering: boolean,
  previousY: number,
  actions: InputAction[],
): void {
  /*
   * Dragging down steps the piece cell by cell, exactly as sideways dragging does, so
   * the finger controls depth instead of switching on a fall the player cannot stop.
   * Pulling back up re-anchors rather than moving up, which lets short repeated strokes
   * cover a tall board on a small screen.
   */
  const targetRows = Math.trunc((frame.my - state.anchorY) / settings.dragCellPixels);
  if (targetRows < state.droppedRows) {
    state.anchorY = frame.my;
    state.droppedRows = 0;
  } else {
    while (state.droppedRows < targetRows) {
      actions.push('moveDown');
      state.droppedRows++;
      state.gestured = true;
      state.axisCommitted = true;
    }
  }
  // Sideways steering starts where descent ends, not at any drift accumulated on the way down.
  if (state.gestured && !steering && frame.my !== previousY) state.anchorX = frame.mx;
}

function gestureReleaseAction(
  state: GestureState,
  frame: GestureFrame,
  settings: InputSettings,
  holdArea: HitArea | null,
): InputAction | null {
  /*
   * Not gated on the axis lock, so a sideways drag can flow straight into a flick without
   * lifting. Measuring the distance from the press is what keeps a ratchet pull-up out:
   * that stroke stays below where the finger landed, never above it. Measuring the shape
   * over the upward stroke alone is what keeps a diagonal swipe out.
   */
  if (
    frame.my - state.flickAnchorY < -settings.hardDropPixels &&
    frame.dy < 0 &&
    frame.vy > settings.hardDropVelocity &&
    Math.abs(frame.mx - state.strokeX) < Math.abs(frame.my - state.strokeY)
  ) {
    return 'hardDrop';
  }

  if (state.gestured) return null;
  // A press that wandered was an aborted drag, not a tap.
  if (Math.hypot(frame.mx, frame.my) > settings.tapMaxPixels) return null;

  // The hold panel is a visible affordance, so tapping it should do what it depicts.
  if (holdArea && contains(holdArea, frame.x, frame.y)) return 'hold';

  return settings.tapRotation === 'ccw' ? 'rotateCcw' : 'rotateCw';
}
