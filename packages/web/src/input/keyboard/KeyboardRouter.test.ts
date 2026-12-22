import { describe, expect, it } from 'vitest';
import type { InputAction } from '@neonfall/core/engine/actions';
import type { PlayerId } from '@neonfall/core/engine/types';
import type { ControlType } from '@neonfall/core/net';
import { DEFAULT_PLAYER_BINDINGS, findConflicts, keyFor, withKey } from '../bindings';
import { KeyboardRouter } from './KeyboardRouter';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '../settings';

function harness(playerCount = 2, overrides: Partial<InputSettings> = {}) {
  const emitted: Array<{ playerId: PlayerId; action: InputAction }> = [];
  const controls: string[] = [];
  const sources: ControlType[] = [];
  const locals: Array<{ playerId: PlayerId; action: string; down: boolean }> = [];
  let clock = 0;

  const router = new KeyboardRouter({
    players: Array.from({ length: playerCount }, (_, index) => ({
      playerId: `p${index + 1}`,
      seat: index,
    })),
    emit: (playerId, action, controlType) => {
      emitted.push({ playerId, action });
      sources.push(controlType);
    },
    control: (action) => controls.push(action),
    local: (playerId, action, down) => locals.push({ playerId, action, down }),
    settings: { ...DEFAULT_INPUT_SETTINGS, ...overrides },
    now: () => clock,
  });

  return {
    router,
    emitted,
    controls,
    sources,
    locals,
    advanceClock: (ms: number) => {
      clock += ms;
    },
    actionsFor: (playerId: PlayerId) =>
      emitted.filter((entry) => entry.playerId === playerId).map((entry) => entry.action),
  };
}

describe('routing keys to seats', () => {
  it('preserves each keyboard and controller action source on the same device', () => {
    const h = harness();
    h.router.press('ArrowLeft');
    h.router.press('Pad0:B0');
    h.router.press('KeyD');
    h.router.press('Pad1:B12');
    expect(h.sources).toEqual(['keyboard', 'gamepad', 'keyboard', 'gamepad']);
    expect(h.emitted.map((entry) => entry.playerId)).toEqual(['p1', 'p1', 'p2', 'p2']);
  });

  it('retains the active held source through repeats and overlapping bindings', () => {
    const h = harness(1, { dasTicks: 1, arrTicks: 1, autoShift: true });
    h.router.press('ArrowLeft');
    h.router.tick();
    h.router.press('Pad0:B14');
    h.router.tick();
    h.router.release('Pad0:B14');
    h.router.tick();
    h.router.press('Pad0:B15');
    h.router.tick();
    expect(h.sources).toEqual(['keyboard', 'keyboard', 'gamepad', 'keyboard', 'gamepad', 'gamepad']);
    expect(h.actionsFor('p1')).toEqual([
      'moveLeft', 'moveLeft', 'moveLeft', 'moveLeft', 'moveRight', 'moveRight',
    ]);
  });

  it('retains soft-drop source across spawn reassertions and releases', () => {
    const h = harness(1);
    h.router.press('Pad0:B13');
    h.router.reassertSoftDrop('p1');
    h.router.press('ArrowDown');
    h.router.release('Pad0:B13');
    h.router.reassertSoftDrop('p1');
    h.router.releaseAll();
    expect(h.sources).toEqual(['gamepad', 'gamepad', 'keyboard', 'keyboard']);
    expect(h.actionsFor('p1')).toEqual(['softDropStart', 'softDropStart', 'softDropStart', 'softDropStop']);
  });

  it('does not emit gameplay provenance for menu, local, or unowned controls', () => {
    const h = harness(1);
    for (const code of ['Escape', 'KeyR', 'Pad0:B9', 'Pad0:B7', 'KeyM', 'Pad2:B0']) {
      h.router.press(code);
    }
    expect(h.sources).toEqual([]);
  });

  it('keeps gamepad attribution with reassigned controllers and custom bindings', () => {
    const h = harness(1, {
      padForSeat: [2],
      padBindings: [{ held: {}, tap: { B2: 'hardDrop' }, control: {}, local: {} }],
    });
    h.router.press('Pad0:B2');
    h.router.press('Pad2:B2');
    expect(h.actionsFor('p1')).toEqual(['hardDrop']);
    expect(h.sources).toEqual(['gamepad']);
  });

  it('sends arrow keys to player one', () => {
    const h = harness();
    h.router.press('ArrowLeft');
    expect(h.actionsFor('p1')).toEqual(['moveLeft']);
    expect(h.actionsFor('p2')).toEqual([]);
  });

  it('sends WASD to player two', () => {
    const h = harness();
    h.router.press('KeyA');
    expect(h.actionsFor('p2')).toEqual(['moveLeft']);
    expect(h.actionsFor('p1')).toEqual([]);
  });

  it('lets both players act on the same tick', () => {
    const h = harness();
    h.router.press('ArrowRight');
    h.router.press('KeyD');

    expect(h.actionsFor('p1')).toEqual(['moveRight']);
    expect(h.actionsFor('p2')).toEqual(['moveRight']);
  });

  it('ignores keys no seat claims', () => {
    const h = harness();
    expect(h.router.press('KeyM')).toBe(false);
    expect(h.emitted).toEqual([]);
  });

  it('only gives a key to one seat', () => {
    const h = harness(4);
    h.router.press('KeyJ');
    expect(h.actionsFor('p3')).toEqual(['moveLeft']);
    expect(h.actionsFor('p1')).toEqual([]);
    expect(h.actionsFor('p2')).toEqual([]);
  });

  it('supports four seats at once', () => {
    const h = harness(4);
    h.router.press('ArrowLeft');
    h.router.press('KeyA');
    h.router.press('KeyJ');
    h.router.press('Numpad4');

    for (const player of ['p1', 'p2', 'p3', 'p4']) {
      expect(h.actionsFor(player), player).toEqual(['moveLeft']);
    }
  });

  it('routes controls to player one only', () => {
    const h = harness();
    h.router.press('Escape');
    expect(h.controls).toEqual(['pause']);
    expect(h.emitted).toEqual([]);
  });

  it('gives a later seat gameplay precedence over player one match controls', () => {
    const h = harness(2);
    h.router.press('KeyR');
    expect(h.actionsFor('p2')).toEqual(['tilt']);
    expect(h.controls).toEqual([]);
  });

  it('keeps only match controls when no human holds a seat', () => {
    const { router, controls, emitted, locals } = harness(0);
    expect(router.press('Escape')).toBe(true);
    expect(router.press('Escape')).toBe(true);
    expect(controls).toEqual(['pause']);
    expect(router.release('Escape')).toBe(true);
    router.press('Escape');
    router.press('KeyR');
    router.releaseAll();
    router.press('KeyR');
    expect(controls).toEqual(['pause', 'pause', 'restart', 'restart']);

    for (const code of ['ArrowLeft', 'ArrowDown', 'Space', 'KeyC', 'Slash', 'KeyA', 'ShiftLeft']) {
      expect(router.press(code)).toBe(false);
    }
    router.tick();
    router.reassertSoftDrop('p1');
    router.releaseAll();
    expect(emitted).toEqual([]);
    expect(locals).toEqual([]);
  });

  it('updates zero-seat control bindings and clears held controls on detach', () => {
    const { router, controls } = harness(0);
    router.configure({
      ...DEFAULT_INPUT_SETTINGS,
      playerBindings: [{ ...DEFAULT_PLAYER_BINDINGS[0]!, control: { KeyM: 'pause' } }],
    });
    expect(router.press('Escape')).toBe(false);
    expect(router.press('KeyM')).toBe(true);
    router.detach();
    router.press('KeyM');
    expect(controls).toEqual(['pause', 'pause']);
  });
});

describe('independent seat state', () => {
  it('auto-shifts each seat on its own schedule', () => {
    const h = harness(2, { dasTicks: 3, arrTicks: 1 });
    h.router.press('ArrowLeft');
    for (let i = 0; i < 5; i++) h.router.tick();

    expect(h.actionsFor('p1').length).toBeGreaterThan(1);
    expect(h.actionsFor('p2')).toEqual([]);
  });

  it('keeps soft drop separate per seat', () => {
    const h = harness();
    h.router.press('ArrowDown');
    h.router.press('KeyS');

    expect(h.actionsFor('p1')).toEqual(['softDropStart']);
    expect(h.actionsFor('p2')).toEqual(['softDropStart']);

    h.router.release('ArrowDown');
    expect(h.actionsFor('p1')).toEqual(['softDropStart', 'softDropStop']);
    expect(h.actionsFor('p2')).toEqual(['softDropStart']);
  });

  it('re-asserts soft drop only for the named player', () => {
    const h = harness();
    h.router.press('ArrowDown');
    h.router.press('KeyS');
    h.emitted.length = 0;

    h.router.reassertSoftDrop('p2');
    expect(h.emitted).toEqual([{ playerId: 'p2', action: 'softDropStart' }]);
  });

  it('releases every seat on blur', () => {
    const h = harness();
    h.router.press('ArrowDown');
    h.router.press('KeyS');
    h.emitted.length = 0;

    h.router.releaseAll();
    expect(h.actionsFor('p1')).toEqual(['softDropStop']);
    expect(h.actionsFor('p2')).toEqual(['softDropStop']);
  });

  it('repeats a soft drop press without turning it into a drop', () => {
    const h = harness();
    h.router.press('KeyS');
    h.router.release('KeyS');
    h.advanceClock(100);
    h.router.press('KeyS');

    expect(h.actionsFor('p2')).toEqual(['softDropStart', 'softDropStop', 'softDropStart']);
    expect(h.actionsFor('p1')).toEqual([]);
  });
});

describe('binding tables', () => {
  it('ships four conflict-free default layouts', () => {
    expect(findConflicts(DEFAULT_PLAYER_BINDINGS)).toEqual([]);
  });

  it('detects a key shared between two seats', () => {
    const clash = [
      DEFAULT_PLAYER_BINDINGS[0]!,
      { ...DEFAULT_PLAYER_BINDINGS[1]!, held: { ArrowLeft: 'left' as const } },
    ];
    const conflicts = findConflicts(clash);
    expect(conflicts.map((c) => c.code)).toContain('ArrowLeft');
  });

  it('reports which seats clash', () => {
    const clash = [
      DEFAULT_PLAYER_BINDINGS[0]!,
      { ...DEFAULT_PLAYER_BINDINGS[1]!, held: { ArrowLeft: 'left' as const } },
    ];
    expect(findConflicts(clash)[0]?.seats).toEqual([0, 1]);
  });

  it('finds the key bound to an action', () => {
    expect(keyFor(DEFAULT_PLAYER_BINDINGS[0]!, 'left')).toBe('ArrowLeft');
    expect(keyFor(DEFAULT_PLAYER_BINDINGS[1]!, 'hardDrop')).toBe('ShiftLeft');
  });

  it('rebinding replaces the previous key for that action', () => {
    const rebound = withKey(DEFAULT_PLAYER_BINDINGS[0]!, 'left', 'KeyG');
    expect(keyFor(rebound, 'left')).toBe('KeyG');
    expect(rebound.held.ArrowLeft).toBeUndefined();
  });

  it('rebinding frees the key from any other action on that seat', () => {
    const rebound = withKey(DEFAULT_PLAYER_BINDINGS[0]!, 'hold', 'ArrowLeft');
    expect(rebound.held.ArrowLeft).toBeUndefined();
    expect(rebound.tap.ArrowLeft).toBe('hold');
  });

  it('honours custom bindings through the router', () => {
    const bindings = DEFAULT_PLAYER_BINDINGS.map((binding) => ({ ...binding }));
    bindings[0] = withKey(bindings[0]!, 'left', 'KeyG');

    const h = harness(1, { playerBindings: bindings });
    h.router.press('KeyG');
    expect(h.actionsFor('p1')).toEqual(['moveLeft']);
  });
});

describe('identify', () => {
  it('says who is asking, unlike pause', () => {
    const h = harness();
    h.router.press('KeyF');
    expect(h.locals).toEqual([{ playerId: 'p2', action: 'identify', down: true }]);
  });

  it('never reaches the match, so nothing is sent to the server', () => {
    const h = harness();
    h.router.press('Slash');
    h.router.release('Slash');
    expect(h.emitted).toEqual([]);
  });

  it('lets go when the key comes up', () => {
    const h = harness();
    h.router.press('Slash');
    h.router.release('Slash');
    expect(h.locals.at(-1)).toEqual({ playerId: 'p1', action: 'identify', down: false });
  });

  it('lets go when the window does, or the highlight outlives the key', () => {
    const h = harness();
    h.router.press('Slash');
    h.router.releaseAll();
    expect(h.locals.at(-1)).toEqual({ playerId: 'p1', action: 'identify', down: false });
  });

  it('does not move the piece', () => {
    const h = harness();
    h.router.press('Slash');
    h.advanceClock(500);
    h.router.tick();
    expect(h.actionsFor('p1')).toEqual([]);
  });

  it('rebinds into the local table rather than the tap table', () => {
    const rebound = withKey(DEFAULT_PLAYER_BINDINGS[0]!, 'identify', 'KeyG');
    expect(rebound.local.KeyG).toBe('identify');
    expect(rebound.tap.KeyG).toBeUndefined();
    expect(keyFor(rebound, 'identify')).toBe('KeyG');
    expect(rebound.local.Slash).toBeUndefined();
  });

  it('counts as a clash when another seat wants the same key', () => {
    const clash = [
      DEFAULT_PLAYER_BINDINGS[0]!,
      withKey(DEFAULT_PLAYER_BINDINGS[1]!, 'hold', 'Slash'),
    ];
    expect(findConflicts(clash).map((c) => c.code)).toContain('Slash');
  });

  it('survives a save written before identify existed', () => {
    const legacy = DEFAULT_PLAYER_BINDINGS.map((binding) => {
      const { local: _local, ...rest } = binding;
      return rest as (typeof DEFAULT_PLAYER_BINDINGS)[number];
    });

    const h = harness(1, { playerBindings: legacy });
    h.router.press('Slash');
    expect(h.locals).toEqual([{ playerId: 'p1', action: 'identify', down: true }]);
  });

  it('reads a legacy layout in settings without throwing', () => {
    const { local: _local, ...legacy } = DEFAULT_PLAYER_BINDINGS[0]!;
    const stored = legacy as (typeof DEFAULT_PLAYER_BINDINGS)[number];

    expect(keyFor(stored, 'identify')).toBeNull();
    expect(keyFor(withKey(stored, 'identify', 'KeyG'), 'identify')).toBe('KeyG');
  });
});
