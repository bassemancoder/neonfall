import type { Page } from '@playwright/test';

export async function installPad(page: Page, count = 1) {
  await page.addInitScript((count) => {
    const pads = Array.from({ length: count }, (_, index) => ({
      index,
      mapping: 'standard',
      buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
      axes: [0, 0, 0, 0],
    }));
    Object.defineProperty(navigator, 'getGamepads', { value: () => pads });
  }, count);
}

async function buttonSequence(page: Page, index: number, states: boolean[], padIndex: number) {
  await page.bringToFront();
  await page.evaluate(
    async ({ index, states, padIndex }) => {
      const pad = navigator.getGamepads()[padIndex];
      const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      for (const [step, pressed] of states.entries()) {
        if (pad) Object.assign(pad.buttons[index], { pressed });
        // The app's poll precedes this callback, so a non-final state reaches exactly one poll.
        await frame();
        if (step === states.length - 1) await frame();
      }
    },
    { index, states, padIndex },
  );
}

export async function button(page: Page, index: number, pressed: boolean, padIndex = 0) {
  await buttonSequence(page, index, [pressed], padIndex);
}

export async function press(page: Page, index: number, padIndex = 0) {
  await buttonSequence(page, index, [true, false], padIndex);
}

export async function stick(page: Page, horizontal: number, vertical: number) {
  await stickSequence(page, [{ horizontal, vertical }]);
}

export async function stickSequence(page: Page, samples: { horizontal: number; vertical: number }[]) {
  await page.evaluate(
    async (samples) => {
      const pad = navigator.getGamepads()[0];
      const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      for (const [index, { horizontal, vertical }] of samples.entries()) {
        if (pad) Object.assign(pad.axes, { 0: horizontal, 1: vertical });
        // The app's poll precedes this callback, so a non-final sample reaches exactly one poll.
        await frame();
        if (index === samples.length - 1) await frame();
      }
    },
    samples,
  );
}
