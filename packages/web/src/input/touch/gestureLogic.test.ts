import { describe, expect, it } from 'vitest';
import type { InputAction } from '@neonfall/core/engine/actions';
import { createGestureState, rebaseGesture, resolveGesture, type GestureFrame } from './gestureLogic';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '../settings';

function frame(overrides: Partial<GestureFrame> = {}): GestureFrame {
  return {
    first: false,
    last: false,
    mx: 0,
    my: 0,
    vy: 0,
    dy: 0,
    touches: 1,
    // Well away from any panel by default.
    x: 200,
    y: 400,
    ...overrides,
  };
}

/** Runs a sequence of pointer frames through one gesture. */
function play(frames: Array<Partial<GestureFrame>>, settings: InputSettings): InputAction[] {
  const state = createGestureState();
  const actions: InputAction[] = [];
  frames.forEach((partial, index) => {
    actions.push(
      ...resolveGesture(
        state,
        frame({ first: index === 0, last: index === frames.length - 1, ...partial }),
        settings,
      ),
    );
  });
  return actions;
}

const settings = DEFAULT_INPUT_SETTINGS;

describe('tap to rotate', () => {
  it('rotates on a clean tap', () => {
    expect(play([{}, {}], settings)).toEqual(['rotateCw']);
  });

  it('rotates even when a press ends on the very first frame', () => {
    expect(play([{ first: true, last: true }], settings)).toEqual(['rotateCw']);
  });

  it('tolerates small finger jitter', () => {
    expect(play([{}, { mx: 5, my: -4 }], settings)).toEqual(['rotateCw']);
  });

  it('honours the counter-clockwise setting', () => {
    expect(play([{}, {}], { ...settings, tapRotation: 'ccw' })).toEqual(['rotateCcw']);
  });

  it('holds on a two-finger tap, since hold has no other gesture', () => {
    expect(play([{}, { touches: 2 }], settings)).toEqual(['hold']);
  });

  it('does not rotate when the press wandered too far', () => {
    expect(play([{}, { mx: 20, my: 0 }], settings)).not.toContain('rotateCw');
  });
});

describe('two-finger swipe up Tilts', () => {
  function swipe(allowTilt: boolean, frames: Array<Partial<GestureFrame>>): InputAction[] {
    const state = createGestureState();
    return frames.flatMap((partial, index) => resolveGesture(state, frame({
      first: index === 0, last: index === frames.length - 1, touches: 2, ...partial,
    }), settings, null, settings.dragCellPixels, allowTilt));
  }
  const up = settings.hardDropPixels + 10;
  const fast = { dy: -1, vy: settings.hardDropVelocity * 3 };

  it('Tilts only where Tilt exists, and never hard drops or steers', () => {
    const frames = [{}, { my: -up / 2, mx: 30, ...fast }, { my: -up, mx: 10, ...fast }];
    expect(swipe(true, frames)).toEqual(['tilt']);
    expect(swipe(false, frames)).toEqual([]);
  });

  it('keeps a two-finger tap as Hold whether or not Tilt exists', () => {
    expect(swipe(true, [{}, {}])).toEqual(['hold']);
    expect(swipe(false, [{}, {}])).toEqual(['hold']);
  });

  it('ignores short, downward or sideways two-finger swipes', () => {
    expect(swipe(true, [{}, { my: -(settings.hardDropPixels - 1) }])).toEqual([]);
    expect(swipe(true, [{}, { my: up }])).toEqual([]);
    expect(swipe(true, [{}, { mx: up * 2, my: -up }])).toEqual([]);
  });

  it('does not Tilt when a second finger joins a one-finger drag', () => {
    const state = createGestureState();
    const actions = [
      ...resolveGesture(state, frame({ first: true }), settings, null, settings.dragCellPixels, true),
      ...resolveGesture(state, frame({ mx: settings.dragCellPixels }), settings, null, settings.dragCellPixels, true),
      ...resolveGesture(state, frame({ last: true, touches: 2, mx: settings.dragCellPixels, my: -up, ...fast }),
        settings, null, settings.dragCellPixels, true),
    ];
    expect(actions).toEqual(['moveRight']);
  });
});

describe('two-finger tap is the only hold', () => {

  /** A sequence of taps sharing one persistent gesture state. */
  function taps(touchCounts: number[]): InputAction[] {
    const state = createGestureState();
    const actions: InputAction[] = [];
    for (const touches of touchCounts) {
      resolveGesture(state, frame({ first: true, touches }), settings);
      actions.push(...resolveGesture(state, frame({ last: true, touches }), settings));
    }
    return actions;
  }

  it('holds on a two-finger tap', () => {
    expect(taps([2])).toEqual(['hold']);
  });

  it('rotates on every single-finger tap, however quickly they repeat', () => {
    expect(taps([1, 1, 1, 1])).toEqual(['rotateCw', 'rotateCw', 'rotateCw', 'rotateCw']);
  });

  it('never holds from repeated single taps', () => {
    expect(taps([1, 1, 1, 1, 1, 1])).not.toContain('hold');
  });

  it('holds again on a second two-finger tap', () => {
    expect(taps([2, 2])).toEqual(['hold', 'hold']);
  });

  it('mixes single and two-finger taps independently', () => {
    expect(taps([1, 2, 1])).toEqual(['rotateCw', 'hold', 'rotateCw']);
  });

  it('treats three fingers as a hold too', () => {
    expect(taps([3])).toEqual(['hold']);
  });

  it('does not hold or steer when two fingers drag rather than tap', () => {
    const actions = play(
      [{ touches: 2 }, { touches: 2, mx: settings.dragCellPixels * 2 }],
      settings,
    );
    expect(actions).toEqual([]);
  });
});

describe('drag to move', () => {
  it('moves one cell per drag threshold crossed', () => {
    const actions = play(
      [{}, { mx: settings.dragCellPixels }, { mx: settings.dragCellPixels * 2 }],
      settings,
    );
    expect(actions.filter((a) => a === 'moveRight')).toHaveLength(2);
  });

  it('moves left for negative drag', () => {
    const actions = play([{}, { mx: -settings.dragCellPixels }], settings);
    expect(actions).toContain('moveLeft');
  });

  it('does not double-count a cell already moved', () => {
    const actions = play(
      [{}, { mx: settings.dragCellPixels }, { mx: settings.dragCellPixels + 4 }],
      settings,
    );
    expect(actions.filter((a) => a === 'moveRight')).toHaveLength(1);
  });

  it('steps back when the finger returns', () => {
    const actions = play([{}, { mx: settings.dragCellPixels }, { mx: 0 }], settings);
    expect(actions).toEqual(['moveRight', 'moveLeft']);
  });

  it('never rotates at the end of a drag', () => {
    const actions = play([{}, { mx: settings.dragCellPixels * 3 }], settings);
    expect(actions).not.toContain('rotateCw');
  });
});

describe('sideways drag follows the drawn column', () => {
  /** Runs one gesture with an explicit column width, as the touch layer measures it. */
  function playColumns(
    frames: Array<Partial<GestureFrame>>,
    columnPixels: number,
  ): InputAction[] {
    const state = createGestureState();
    const actions: InputAction[] = [];
    frames.forEach((partial, index) => {
      actions.push(
        ...resolveGesture(
          state,
          frame({ first: index === 0, last: index === frames.length - 1, ...partial }),
          settings,
          null,
          columnPixels,
        ),
      );
    });
    return actions;
  }

  /*
   * A column is wider than the fixed setting on a roomy phone, so measuring the drag in
   * settings pixels would move the piece further than the finger did. Four columns is
   * where the two first disagree.
   */
  const COLUMN = 40;

  it('moves one column per column dragged, not one per setting', () => {
    const actions = playColumns([{}, { mx: COLUMN * 4 }], COLUMN);
    expect(actions.filter((a) => a === 'moveRight')).toHaveLength(4);
  });

  it.each([-1, 1])('snaps to the nearest column in direction %i', (direction) => {
    const action = direction > 0 ? 'moveRight' : 'moveLeft';
    expect(playColumns([{}, { mx: direction * (COLUMN / 2 - 1) }], COLUMN)).toEqual([]);
    expect(playColumns([{}, { mx: direction * COLUMN / 2 }], COLUMN)).toEqual([action]);
  });

  it('keeps tap-sized movement from committing horizontal steering on narrow columns', () => {
    const actions = playColumns([{}, { mx: settings.tapMaxPixels }], 26);
    expect(actions).toEqual(['rotateCw']);
  });

  it.each([15, 18, 19])('moves only one column for a small drag with %ipx columns', (column) => {
    for (const direction of [-1, 1]) {
      const action = direction > 0 ? 'moveRight' : 'moveLeft';
      const mx = direction * 30;
      expect(playColumns([{}, { mx }, { mx }], column)).toEqual([action]);
      expect(playColumns([{}, { mx: direction * 52 }], column)).toEqual([action, action]);
    }
  });

  it.each([-1, 1])('tracks repeated crossings of the press position without a double-width dead zone (%i)', (direction) => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings, null, COLUMN);
    let moved = 0;
    for (const columns of [0.75, -0.75, 0.75, -0.75, 0.75, -0.75]) {
      const actions = resolveGesture(state, frame({ mx: direction * columns * COLUMN }), settings, null, COLUMN);
      for (const action of actions) moved += action === 'moveRight' ? 1 : action === 'moveLeft' ? -1 : 0;
      expect(moved).toBe(direction * Math.sign(columns));
    }
  });

  it.each([16, 26, 32, 40])('does not stick near the press position during a continuous sweep with %ipx columns', (column) => {
    const step = Math.max(column, settings.dragCellPixels);
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings, null, column);
    resolveGesture(state, frame({ mx: step * 2 }), settings, null, column);
    const centrePositions: number[] = [];
    for (let mx = step * 2; mx >= -step * 2; mx--) {
      resolveGesture(state, frame({ mx }), settings, null, column);
      if (state.movedCells === 0) centrePositions.push(mx);
    }
    expect(centrePositions.length).toBeGreaterThan(0);
    expect(Math.max(...centrePositions) - Math.min(...centrePositions)).toBeLessThanOrEqual(step);
  });

  it('leaves downward dragging on the fixed setting', () => {
    const rows = settings.dragCellPixels * 3;
    const actions = playColumns([{}, { my: rows }], COLUMN);
    expect(actions.filter((a) => a === 'moveDown')).toHaveLength(3);
  });
});

describe('tapping the hold panel', () => {
  const holdArea = { x: 20, y: 30, width: 80, height: 60 };

  /** One tap at a position, with the hold panel wired up. */
  function tapAt(x: number, y: number, overrides: Partial<GestureFrame> = {}): InputAction[] {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true, x, y, ...overrides }), settings, holdArea);
    return resolveGesture(state, frame({ last: true, x, y, ...overrides }), settings, holdArea);
  }

  it('holds when tapped in the middle of the panel', () => {
    expect(tapAt(60, 60)).toEqual(['hold']);
  });

  it('holds on the panel edges', () => {
    expect(tapAt(20, 30)).toEqual(['hold']);
    expect(tapAt(100, 90)).toEqual(['hold']);
  });

  it('rotates when tapped just outside the panel', () => {
    expect(tapAt(19, 60)).toEqual(['rotateCw']);
    expect(tapAt(101, 60)).toEqual(['rotateCw']);
    expect(tapAt(60, 29)).toEqual(['rotateCw']);
    expect(tapAt(60, 91)).toEqual(['rotateCw']);
  });

  it('rotates when tapped over the well', () => {
    expect(tapAt(200, 400)).toEqual(['rotateCw']);
  });

  it('does not hold when a drag starts on the panel', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true, x: 60, y: 60 }), settings, holdArea);
    const actions = resolveGesture(
      state,
      frame({ last: true, x: 60, y: 60, mx: settings.dragCellPixels * 2 }),
      settings,
      holdArea,
    );
    expect(actions).not.toContain('hold');
  });

  it('still rotates everywhere when no hold panel is supplied', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true, x: 60, y: 60 }), settings);
    expect(resolveGesture(state, frame({ last: true, x: 60, y: 60 }), settings)).toEqual([
      'rotateCw',
    ]);
  });
});

describe('rebasing when a new piece spawns', () => {
  const { dragCellPixels } = settings;

  /** Drags down far enough to step the piece down, without lifting. */
  function draggingDownGesture() {
    const state = createGestureState();
    const actions: InputAction[] = [];
    actions.push(...resolveGesture(state, frame({ first: true }), settings));
    actions.push(...resolveGesture(state, frame({ my: dragCellPixels * 2 }), settings));
    return { state, actions };
  }

  it('locks to the vertical axis while dragging down', () => {
    const { state, actions } = draggingDownGesture();
    expect(actions).toContain('moveDown');
    expect(state.axis).toBe('y');
  });

  it('allows a deliberate sideways turn without needing a spawn or rebase', () => {
    const { state } = draggingDownGesture();
    const actions = resolveGesture(
      state,
      frame({ my: dragCellPixels * 2, mx: dragCellPixels * 2 }),
      settings,
    );
    expect(actions).toEqual(['moveRight', 'moveRight']);
  });

  it('allows sideways movement after a rebase without lifting the finger', () => {
    const { state } = draggingDownGesture();
    rebaseGesture(state);

    const actions = resolveGesture(
      state,
      frame({ my: dragCellPixels * 2, mx: dragCellPixels * 2 }),
      settings,
    );

    expect(actions).toEqual(['moveRight', 'moveRight']);
    expect(state.axis).toBe('x');
  });

  it('emits nothing by itself', () => {
    const { state } = draggingDownGesture();
    rebaseGesture(state);
    expect(resolveGesture(state, frame({ my: dragCellPixels * 2 }), settings)).toEqual([]);
  });

  it('does not carry the descent into the next piece', () => {
    const { state } = draggingDownGesture();
    rebaseGesture(state);

    // Holding still at the same depth must not step the new piece down.
    const held = resolveGesture(state, frame({ my: dragCellPixels * 2 }), settings);
    expect(held).not.toContain('moveDown');
  });

  it('resumes stepping only on fresh downward movement', () => {
    const { state } = draggingDownGesture();
    rebaseGesture(state);

    const deeper = resolveGesture(state, frame({ my: dragCellPixels * 4 }), settings);
    expect(deeper).toEqual(['moveDown', 'moveDown']);
  });

  it('rebases sideways travel at the last known position using the drawn column width', () => {
    const state = createGestureState();
    const column = 40;
    resolveGesture(state, frame({ first: true }), settings, null, column);
    resolveGesture(state, frame({ mx: -83, my: 10 }), settings, null, column);
    rebaseGesture(state);

    expect(
      resolveGesture(state, frame({ mx: -123, my: 10 }), settings, null, column),
    ).toEqual(['moveLeft']);
  });

  it.each(['before press', 'after press'])(
    'keeps the first swipe after a hard drop when spawn arrives %s',
    (timing) => {
      const state = createGestureState();
      resolveGesture(state, frame({ first: true }), settings);
      expect(
        resolveGesture(
          state,
          frame({ last: true, my: -100, dy: -1, vy: 1 }),
          settings,
        ),
      ).toEqual(['hardDrop']);

      if (timing === 'before press') rebaseGesture(state);
      resolveGesture(state, frame({ first: true }), settings);
      if (timing === 'after press') rebaseGesture(state);

      expect(
        resolveGesture(state, frame({ mx: -dragCellPixels * 2 }), settings),
      ).toEqual(['moveLeft', 'moveLeft']);
      expect(
        resolveGesture(state, frame({ last: true, mx: -dragCellPixels * 2 }), settings),
      ).toEqual([]);
    },
  );

  it('does not turn the release of a rebased drag into a tap', () => {
    const { state } = draggingDownGesture();
    rebaseGesture(state);
    expect(
      resolveGesture(state, frame({ last: true, my: dragCellPixels * 2 }), settings),
    ).toEqual([]);
  });

  it('is harmless when no gesture is in progress', () => {
    const state = createGestureState();
    rebaseGesture(state);
    expect(state).toEqual(createGestureState());
    resolveGesture(state, frame({ first: true }), settings);
    expect(resolveGesture(state, frame({ last: true }), settings)).toEqual(['rotateCw']);
  });

  it('ignores a spawn notification after the finger has lifted', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ last: true }), settings);
    const released = { ...state };
    rebaseGesture(state);
    expect(state).toEqual(released);
  });

  it('starts a fresh gesture cleanly after a rebase', () => {
    const { state } = draggingDownGesture();
    rebaseGesture(state);
    resolveGesture(state, frame({ first: true }), settings);

    expect(state.anchorX).toBe(0);
    expect(state.anchorY).toBe(0);
    expect(state.axis).toBe('none');
  });
});

describe('axis locking', () => {
  const flickUp = { dy: -1, vy: settings.hardDropVelocity + 0.4 };

  it.each([
    { dx: -1, dy: -1 },
    { dx: -1, dy: 1 },
    { dx: 1, dy: -1 },
    { dx: 1, dy: 1 },
  ])('corrects an initial vertical wobble before steering ($dx, $dy)', ({ dx, dy }) => {
    const action = dx < 0 ? 'moveLeft' : 'moveRight';
    const actions = play(
      [
        {},
        { mx: dx * 2, my: dy * 13, dy },
        { mx: dx * settings.dragCellPixels * 3, my: dy * 13 },
      ],
      settings,
    );
    expect(actions).toEqual([action, action, action]);
  });

  it('corrects an initial sideways wobble before dragging down', () => {
    expect(
      play([{}, { mx: 13, my: 2 }, { mx: 13, my: settings.dragCellPixels * 2 }], settings),
    ).toEqual(['moveDown', 'moveDown']);
  });

  it('allows an initial wobble to be corrected after a spawn within an existing drag', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ my: 52 }), settings);
    rebaseGesture(state);
    resolveGesture(state, frame({ mx: 2, my: 65, dy: 1 }), settings);

    expect(resolveGesture(state, frame({ mx: -52, my: 65 }), settings)).toEqual([
      'moveLeft',
      'moveLeft',
    ]);
  });

  it('keeps a deliberate upward stroke from steering even before it reaches drop distance', () => {
    expect(
      play(
        [{}, { my: -30, ...flickUp }, { mx: 100, my: -30 }],
        settings,
      ),
    ).toEqual([]);
  });

  it('allows sideways steering after a ratchet has reset its row counter', () => {
    const actions = play(
      [{}, { my: 52 }, { my: 0 }, { mx: 78, my: 0 }],
      settings,
    );
    expect(actions).toEqual(['moveDown', 'moveDown', 'moveRight', 'moveRight', 'moveRight']);
  });

  it('ignores sideways drift on a flick up', () => {
    const actions = play([{}, { my: -80, mx: 30, ...flickUp }], settings);
    expect(actions).toEqual(['hardDrop']);
  });

  it('ignores sideways drift on a drag down', () => {
    const actions = play([{}, { my: settings.dragCellPixels * 2, mx: 30 }], settings);
    expect(actions).toEqual(['moveDown', 'moveDown']);
  });

  it('ignores vertical drift on a sideways drag', () => {
    const actions = play(
      [{}, { mx: settings.dragCellPixels * 2, my: settings.dragCellPixels + 20 }],
      settings,
    );
    expect(actions).toEqual(['moveRight', 'moveRight']);
  });

  it('keeps the committed axis even if the gesture later reverses shape', () => {
    const actions = play(
      [{}, { mx: 30, my: 0 }, { mx: 30, my: 200 }, { mx: 30, my: 200 }],
      settings,
    );
    expect(actions).not.toContain('moveDown');
  });

  it('keeps a continuing diagonal descent vertical despite accumulated sideways drift', () => {
    const actions = play([{}, { mx: 0, my: 40 }, { mx: 20, my: 80 }, { mx: 40, my: 120 }], settings);
    expect(actions).not.toContain('moveRight');
  });

  it('commits to whichever axis dominates at the lock distance', () => {
    const horizontal = play([{}, { mx: 13, my: 4 }, { mx: 60, my: 60 }], settings);
    expect(horizontal).toContain('moveRight');

    const vertical = play([{}, { mx: 4, my: 13 }, { mx: 60, my: 60 }], settings);
    expect(vertical).toContain('moveDown');
  });

  it('does not lock on movement small enough to still be a tap', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true, mx: 0, my: 0 }), settings);
    resolveGesture(state, frame({ mx: 4, my: 3 }), settings);
    expect(state.axis).toBe('none');
  });

  it('starts each gesture unlocked', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ mx: 60, my: 0 }), settings);
    expect(state.axis).toBe('x');

    resolveGesture(state, frame({ first: true }), settings);
    expect(state.axis).toBe('none');
  });
});

describe('vertical gestures', () => {
  const { dragCellPixels } = settings;

  it('steps down one cell per cell dragged', () => {
    const actions = play([{}, { my: dragCellPixels * 3 }], settings);
    expect(actions).toEqual(['moveDown', 'moveDown', 'moveDown']);
  });

  it('stops descending the moment the finger stops', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ my: dragCellPixels * 3 }), settings);

    // Finger held still at the same depth: the piece must not keep falling.
    expect(resolveGesture(state, frame({ my: dragCellPixels * 3 }), settings)).toEqual([]);
  });

  it('never moves the piece back up when the finger is pulled up', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ my: dragCellPixels * 3 }), settings);

    expect(resolveGesture(state, frame({ my: dragCellPixels }), settings)).toEqual([]);
  });

  it('lets a second downward stroke keep descending after pulling back up', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ my: dragCellPixels * 3 }), settings);
    // Pull back up to re-anchor, so a short screen can still drive a long descent.
    resolveGesture(state, frame({ my: dragCellPixels }), settings);

    const again = resolveGesture(state, frame({ my: dragCellPixels * 3 }), settings);
    expect(again).toEqual(['moveDown', 'moveDown']);
  });

  it('only descends when the movement is mostly vertical', () => {
    const actions = play([{}, { my: dragCellPixels + 5, mx: dragCellPixels + 60 }], settings);
    expect(actions).not.toContain('moveDown');
  });

  it('hard drops on a fast upward flick', () => {
    const actions = play(
      [{}, { my: -(settings.hardDropPixels + 20), dy: -1, vy: settings.hardDropVelocity + 0.4 }],
      settings,
    );
    expect(actions).toContain('hardDrop');
  });

  it('hard drops on a flick delivered over many frames, as a real finger does', () => {
    const flick = { dy: -1, vy: settings.hardDropVelocity + 0.4 };
    const actions = play(
      [{}, { my: -20, ...flick }, { my: -45, ...flick }, { my: -70, ...flick }, { my: -90, ...flick }],
      settings,
    );
    expect(actions).toContain('hardDrop');
  });

  it('still hard drops when the flick starts from a rebase, not the press', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ my: settings.dragCellPixels * 2 }), settings);
    rebaseGesture(state);
    resolveGesture(state, frame({ my: settings.dragCellPixels * 2 }), settings);

    const flick = { dy: -1, vy: settings.hardDropVelocity + 0.4 };
    const from = settings.dragCellPixels * 2;
    resolveGesture(state, frame({ my: from - 30, ...flick }), settings);
    const dropped = resolveGesture(
      state,
      frame({ my: from - (settings.hardDropPixels + 20), last: true, ...flick }),
      settings,
    );
    expect(dropped).toContain('hardDrop');
  });

  it('ignores a slow upward drag', () => {
    const actions = play([{}, { my: -(settings.hardDropPixels + 20), dy: -1, vy: 0.05 }], settings);
    expect(actions).not.toContain('hardDrop');
  });

  it('ignores a fast downward flick', () => {
    const actions = play([{}, { my: settings.hardDropPixels + 20, dy: 1, vy: 2 }], settings);
    expect(actions).not.toContain('hardDrop');
  });
});

describe('resting on a cell boundary', () => {
  const cell = settings.dragCellPixels;

  function dragging() {
    const state = createGestureState();
    const seen: InputAction[] = [];
    resolveGesture(state, frame({ first: true }), settings);
    return {
      seen,
      step: (mx: number) => {
        seen.push(...resolveGesture(state, frame({ mx }), settings));
      },
    };
  }

  it.each([-1, 1])('holds still while the finger jitters across the edge (direction %i)', (direction) => {
    const { seen, step } = dragging();
    const edge = cell * 2.5;
    step(direction * (edge + 1));

    // A pixel either side of the boundary is noise, not an instruction.
    for (const mx of [edge - 1, edge + 1, edge - 2, edge + 2, edge]) step(direction * mx);

    const action = direction > 0 ? 'moveRight' : 'moveLeft';
    expect(seen).toEqual([action, action, action]);
  });

  it('still turns around when the finger means it', () => {
    const { seen, step } = dragging();
    step(cell * 3);
    step(cell * 2);

    expect(seen).toEqual(['moveRight', 'moveRight', 'moveRight', 'moveLeft']);
  });

  it('never lags a drag that keeps going the same way', () => {
    const { seen, step } = dragging();
    for (let i = 1; i <= 4; i++) step(cell * i);

    expect(seen).toEqual(['moveRight', 'moveRight', 'moveRight', 'moveRight']);
  });
});

describe('sliding then flicking without lifting', () => {
  const flick = { dy: -1, vy: settings.hardDropVelocity + 0.4 };
  const across = settings.dragCellPixels * 2;
  const up = -(settings.hardDropPixels + 10);

  it.each([-1, 1])('keeps tracking a horizontal reversal with upward drift (direction %i)', (direction) => {
    const state = createGestureState();
    const column = 32;
    resolveGesture(state, frame({ first: true }), settings, null, column);
    let moved = 0;
    for (const [index, target] of [1, 2, 3, 2, 1, 0, -1].entries()) {
      const actions = resolveGesture(state, frame({
        mx: direction * target * column, my: -2 * (index + 1), dy: -1, vy: 0.1,
      }), settings, null, column);
      for (const action of actions) moved += action === 'moveRight' ? 1 : action === 'moveLeft' ? -1 : 0;
      expect(moved, `piece position after pointer reaches column ${direction * target}`).toBe(target === 0 ? 0 : direction * target);
      expect(actions).not.toContain('hardDrop');
    }
  });

  it.each([-1, 1])('recognizes a real flick after a drifting reversal (direction %i)', (direction) => {
    const state = createGestureState();
    const column = 32;
    resolveGesture(state, frame({ first: true }), settings, null, column);
    for (const [index, target] of [1, 2, 3, 2, 1, 0, -1].entries()) {
      resolveGesture(state, frame({
        mx: direction * target * column, my: -2 * (index + 1), dy: -1, vy: 0.1,
      }), settings, null, column);
    }
    expect(resolveGesture(state, frame({
      mx: -direction * column + direction * 4, my: -34, ...flick,
    }), settings, null, column)).toEqual([]);
    expect(resolveGesture(state, frame({
      mx: -direction * column + direction * 8, my: -100, ...flick, last: true,
    }), settings, null, column)).toEqual(['hardDrop']);
  });

  it('drops after a sideways drag, in one continuous gesture', () => {
    const actions = play([{}, { mx: -across }, { mx: -across, my: up, ...flick }], settings);
    expect(actions).toEqual(['moveLeft', 'moveLeft', 'hardDrop']);
  });

  it('refuses a diagonal swipe, where the sideways travel dominates', () => {
    const actions = play([{}, { mx: -120, my: up, ...flick }], settings);
    expect(actions).not.toContain('hardDrop');
  });

  it('stops steering once the flick is under way, so the drop lands where it was aimed', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    const placed = resolveGesture(state, frame({ mx: -across }), settings);
    expect(placed).toEqual(['moveLeft', 'moveLeft']);

    // A thumb pivots as it rises, so the flick arcs back sideways on the way up.
    const rising = resolveGesture(state, frame({ mx: -across + 10, my: -20, ...flick }), settings);
    const lifted = resolveGesture(
      state,
      frame({ mx: -across + 22, my: up, last: true, ...flick }),
      settings,
    );

    expect(rising).toEqual([]);
    expect(lifted).toEqual(['hardDrop']);
  });

  it('keeps steering while the finger has not committed to rising', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ mx: -across }), settings);

    // Sideways travel still outruns the rise, so this is steering rather than a flick.
    const wobbled = resolveGesture(state, frame({ mx: -across - 30, my: -6, dy: -1 }), settings);
    expect(wobbled).toEqual(['moveLeft']);
  });

  // The recorded mis-drop now aims at the nearest third column; the flick must not steer.
  it('does not steer during the recorded boundary flick', () => {
    const state = createGestureState();
    const seen: InputAction[] = [];
    const step = (partial: Partial<GestureFrame>) => {
      seen.push(...resolveGesture(state, frame(partial), settings));
    };

    step({ first: true });
    step({ mx: -28, my: 11, dy: 1 });
    step({ mx: -57, my: 18, dy: 1 });
    step({ mx: -71, my: 25, dy: 1 });
    step({ mx: -76, my: 26, dy: 1 });
    step({ mx: -77, my: 22, dy: -1, vy: 0.02 });
    step({ mx: -78, my: 15, dy: -1, vy: 0.4 });
    step({ mx: -81, my: 2, dy: -1, vy: 0.85 });
    step({ mx: -84, my: -30, dy: -1, vy: 1.25 });
    step({ mx: -78, my: -99, dy: -1, vy: 1.15, last: true });

    expect(seen).toEqual(['moveLeft', 'moveLeft', 'moveLeft', 'hardDrop']);
  });

  it.each([-1, 1])('protects the aim when a flick starts just before a nearest-column boundary (%i)', (direction) => {
    const state = createGestureState();
    const action = direction > 0 ? 'moveRight' : 'moveLeft';
    resolveGesture(state, frame({ first: true }), settings);
    const edge = settings.dragCellPixels * 2.5;
    expect(resolveGesture(state, frame({ mx: direction * (edge - 1) }), settings)).toEqual([action, action]);
    expect(resolveGesture(state, frame({
      mx: direction * edge, my: -4, dy: -1, vy: 0.02,
    }), settings)).toEqual([]);
    expect(resolveGesture(state, frame({
      mx: direction * (edge + 2), my: -20, ...flick,
    }), settings)).toEqual([]);
    expect(resolveGesture(state, frame({
      mx: direction * (edge + 4), my: up, ...flick, last: true,
    }), settings)).toEqual(['hardDrop']);
  });

  it('refuses a sideways drag that ends in a slow lift', () => {
    const actions = play(
      [{}, { mx: -across }, { mx: -across, my: up, dy: -1, vy: 0.05 }],
      settings,
    );
    expect(actions).not.toContain('hardDrop');
  });

  it('refuses a fast ratchet pull-up, which stays below where the finger landed', () => {
    const actions = play(
      [{}, { my: settings.dragCellPixels * 3, dy: 1 }, { my: 0, ...flick }],
      settings,
    );
    expect(actions).toContain('moveDown');
    expect(actions).not.toContain('hardDrop');
  });
});

describe('gesture isolation', () => {
  it('resets accumulated state between gestures', () => {
    const state = createGestureState();
    resolveGesture(state, frame({ first: true }), settings);
    resolveGesture(state, frame({ mx: settings.dragCellPixels * 2 }), settings);
    resolveGesture(state, frame({ last: true, mx: settings.dragCellPixels * 2 }), settings);

    const second = resolveGesture(state, frame({ first: true }), settings);
    expect(second).toEqual([]);
    expect(state.movedCells).toBe(0);
    expect(state.gestured).toBe(false);

    expect(resolveGesture(state, frame({ last: true }), settings)).toEqual(['rotateCw']);
  });
});
