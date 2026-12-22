import { describe, expect, it } from 'vitest';
import { GamepadReader } from './GamepadReader';
import { PAD_BUTTON, type PadSnapshot } from './gamepad';

function pad(index: number, buttons: number[], axes: number[] = [0, 0, 0, 0]): PadSnapshot {
  const pressed = new Set(buttons);
  return {
    index,
    mapping: 'standard',
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.has(i) })),
    axes,
  };
}

function harness() {
  const events: string[] = [];
  let pads: readonly (PadSnapshot | null)[] = [];

  const reader = new GamepadReader({
    press: (code) => events.push(`down ${code}`),
    release: (code) => events.push(`up ${code}`),
    read: () => pads,
  });

  return {
    events,
    reader,
    set(next: readonly (PadSnapshot | null)[]) {
      pads = next;
    },
  };
}

describe('polling gamepads', () => {
  it('turns a held button into one press, not one per frame', () => {
    const h = harness();
    h.set([pad(0, [PAD_BUTTON.a])]);
    h.reader.poll();
    h.reader.poll();
    h.reader.poll();

    expect(h.events).toEqual(['down Pad0:B0']);
  });

  it('reports the release when the button comes up', () => {
    const h = harness();
    h.set([pad(0, [PAD_BUTTON.a])]);
    h.reader.poll();
    h.set([pad(0, [])]);
    h.reader.poll();

    expect(h.events).toEqual(['down Pad0:B0', 'up Pad0:B0']);
  });

  it('keeps four pads independent', () => {
    const h = harness();
    h.set([pad(0, [PAD_BUTTON.a]), pad(1, [PAD_BUTTON.a]), pad(2, []), pad(3, [PAD_BUTTON.b])]);
    h.reader.poll();

    expect(h.events.sort()).toEqual(['down Pad0:B0', 'down Pad1:B0', 'down Pad3:B1']);
  });

  it('releases everything a pad was holding when it is unplugged', () => {
    const h = harness();
    h.set([pad(0, [PAD_BUTTON.dpadLeft])]);
    h.reader.poll();

    h.set([]);
    h.reader.poll();

    // Otherwise the seat keeps sliding left with nothing attached to stop it.
    expect(h.events).toEqual(['down Pad0:B14', 'up Pad0:B14']);
  });

  it('survives the empty slots the browser pads its list with', () => {
    const h = harness();
    h.set([null, pad(1, [PAD_BUTTON.a]), null, null]);
    h.reader.poll();

    expect(h.events).toEqual(['down Pad1:B0']);
  });

  it('lets go of everything when asked', () => {
    const h = harness();
    h.set([pad(0, [PAD_BUTTON.a, PAD_BUTTON.dpadLeft])]);
    h.reader.poll();
    h.events.length = 0;

    h.reader.releaseAll();

    expect(h.events.sort()).toEqual(['up Pad0:B0', 'up Pad0:B14']);
  });

  it('reads the stick crossing the deadzone as a press', () => {
    const h = harness();
    h.set([pad(0, [], [-0.1, 0, 0, 0])]);
    h.reader.poll();
    h.set([pad(0, [], [-0.9, 0, 0, 0])]);
    h.reader.poll();

    expect(h.events).toEqual(['down Pad0:left']);
  });
});
