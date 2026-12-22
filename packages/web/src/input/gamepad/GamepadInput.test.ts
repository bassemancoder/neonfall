import { describe, expect, it } from 'vitest';
import { GamepadInput } from './GamepadInput';
import type { PadSnapshot } from './gamepad';

function pad(buttons: number[], axes = [0, 0, 0, 0]): PadSnapshot[] {
  return [
    {
      index: 0,
      mapping: 'standard',
      buttons: Array.from({ length: 17 }, (_, index) => ({ pressed: buttons.includes(index) })),
      axes,
    },
  ];
}

describe('gamepad input ownership', () => {
  it('does not carry a held confirm through a context change', () => {
    const input = new GamepadInput();
    const received: string[] = [];
    input.subscribe({ priority: 0, press: (code) => received.push(code) });
    const leave = input.subscribe({ priority: 10, press: () => leave() });
    input.poll(pad([0]), 0);
    input.poll(pad([0]), 500);
    expect(received).toEqual([]);
    input.poll(pad([]), 510);
    input.poll(pad([0]), 520);
    expect(received).toEqual(['Pad0:B0']);
  });

  it('repeats directions but never confirm and releases disconnected controls', () => {
    const input = new GamepadInput();
    const presses: string[] = [];
    const releases: string[] = [];
    input.subscribe({
      priority: 10,
      repeat: true,
      press: (code) => presses.push(code),
      release: (code) => releases.push(code),
    });
    input.poll(pad([13]), 0);
    input.poll(pad([13]), 349);
    input.poll(pad([13]), 350);
    expect(presses).toEqual(['Pad0:B13', 'Pad0:B13']);
    input.poll([], 400);
    expect(releases).toEqual(['Pad0:B13']);
    input.poll(pad([0]), 500);
    input.poll(pad([0]), 1000);
    expect(presses).toHaveLength(3);
  });

  it('cancels the old owner and suppresses controls held while backgrounded', () => {
    const input = new GamepadInput();
    const events: string[] = [];
    input.subscribe({
      priority: 0,
      press: (code) => events.push(code),
      cancel: () => events.push('cancel'),
    });
    input.poll(pad([14]), 0);
    input.poll(pad([14]), 10, true);
    input.poll(pad([14]), 20);
    expect(events).toEqual(['Pad0:B14', 'cancel']);
  });

  it('uses hysteresis for menu sticks without duplicating gameplay axis codes', () => {
    const input = new GamepadInput();
    const events: string[] = [];
    input.subscribe({ priority: 10, repeat: true, press: (code) => events.push(code) });
    input.poll(pad([], [0.55, 0, 0, 0]), 0);
    expect(events).toEqual([]);
    input.poll(pad([], [0.65, 0, 0, 0]), 10);
    input.poll(pad([], [0.5, 0, 0, 0]), 20);
    input.poll(pad([], [0.65, 0, 0, 0]), 30);
    expect(events).toEqual(['Pad0:menuRight']);
    input.poll(pad([], [0.3, 0, 0, 0]), 40);
    input.poll(pad([], [0.65, 0, 0, 0]), 50);
    expect(events).toEqual(['Pad0:menuRight', 'Pad0:menuRight']);
  });

  it('delivers a system back only to the active scope and blocks held controls', () => {
    const input = new GamepadInput();
    const events: string[] = [];
    input.subscribe({ priority: 0, press: (code) => events.push(`game ${code}`), systemBack: () => events.push('game back') });
    const close = input.subscribe({ priority: 10, press: (code) => events.push(`menu ${code}`), systemBack: () => events.push('menu back') });
    input.poll(pad([0]), 0);
    expect(input.systemBack()).toBe(true);
    input.poll(pad([0]), 10);
    expect(events).toEqual(['menu Pad0:B0', 'menu back']);
    close();
    expect(input.systemBack()).toBe(true);
    expect(events.at(-1)).toBe('game back');
  });

  it('reports a system back as unhandled when the active scope has no handler', () => {
    const input = new GamepadInput();
    const events: string[] = [];
    expect(input.systemBack()).toBe(false);
    input.subscribe({ priority: 0, press: () => undefined, systemBack: () => events.push('game back') });
    input.subscribe({ priority: 10, press: () => undefined });
    expect(input.systemBack()).toBe(false);
    expect(events).toEqual([]);
  });
});
