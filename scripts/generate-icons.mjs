// Generates the app and PWA icon set. Run with: node scripts/generate-icons.mjs
// The "N" is rendered by Chromium with the main menu wordmark's own CSS (MenuHeader.module.css) over the
// title backdrop's gradient (render/canvas2d/background.ts), so the icon matches what players see on launch.
// Segoe UI is the wordmark's font; on machines without it the browser falls back to system-ui.
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'web', 'public', 'icons');

const TARGETS = [
  { file: 'icon-192.png', size: 192, letter: 0.74 },
  { file: 'icon-512.png', size: 512, letter: 0.74 },
  // Maskable icons are cropped to a circle; the letter and its glow stay inside the 80% safe zone.
  { file: 'icon-maskable-512.png', size: 512, letter: 0.56 },
  { file: 'apple-touch-icon.png', size: 180, letter: 0.7 },
  { file: 'favicon-32.png', size: 32, letter: 0.92, small: true },
];

/** Wordmark glow radii relative to its font size (10px / 32px / 64px at a 68px wordmark). */
function iconHtml({ size, letter, small = false }) {
  const font = size * letter;
  const glow = (ratio) => `${(font * ratio).toFixed(2)}px`;
  // Tiny favicons cannot hold the wide outer glow without washing the letter out.
  const shadow = small
    ? `0 0 ${glow(0.08)} #22f0ff`
    : `0 0 ${glow(0.147)} #22f0ff, 0 0 ${glow(0.47)} rgba(34, 240, 255, 0.55), 0 0 ${glow(0.94)} rgba(255, 47, 185, 0.35)`;
  return `<!doctype html><html><head><style>
    html, body { margin: 0; width: ${size}px; height: ${size}px; overflow: hidden; }
    body {
      display: grid; place-items: center;
      background: linear-gradient(160deg, #090d18 0%, #05010f 50%, #0d091b 100%);
    }
    .n {
      font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      font-weight: 800; font-size: ${font.toFixed(2)}px; line-height: 1;
      color: #22f0ff; text-shadow: ${shadow};
    }
  </style></head><body><span class="n">N</span></body></html>`;
}

/**
 * Line boxes centre the font's ascent/descent, not the capital, so the N sits low. Measure the
 * rendered glyph's ink and move it until its own centre is the tile's centre.
 */
async function centreGlyph(page) {
  return page.evaluate(() => {
    const element = globalThis.document.querySelector('.n');
    const style = globalThis.getComputedStyle(element);
    const context = globalThis.document.createElement('canvas').getContext('2d');
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const metrics = context.measureText('N');
    const box = element.getBoundingClientRect();
    // With line-height 1 the font's ascent/descent are centred in the box; the baseline follows.
    const baseline = box.top + (box.height - (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent)) / 2
      + metrics.fontBoundingBoxAscent;
    const inkTop = baseline - metrics.actualBoundingBoxAscent;
    const inkBottom = baseline + metrics.actualBoundingBoxDescent;
    const inkLeft = box.left + (box.width - metrics.width) / 2 - metrics.actualBoundingBoxLeft;
    const inkRight = box.left + (box.width - metrics.width) / 2 + metrics.actualBoundingBoxRight;
    const view = globalThis.document.documentElement;
    const dx = view.clientWidth / 2 - (inkLeft + inkRight) / 2;
    const dy = view.clientHeight / 2 - (inkTop + inkBottom) / 2;
    element.style.transform = `translate(${dx}px, ${dy}px)`;
    return { dx, dy };
  });
}

mkdirSync(OUT_DIR, { recursive: true });
// Grayscale antialiasing: LCD subpixel text leaves blue/green fringes on a tiny favicon.
const browser = await chromium.launch({ args: ['--disable-lcd-text'] });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const target of TARGETS) {
    await page.setViewportSize({ width: target.size, height: target.size });
    await page.setContent(iconHtml(target));
    await page.evaluate(() => globalThis.document.fonts.ready);
    await centreGlyph(page);
    await page.screenshot({ path: resolve(OUT_DIR, target.file), clip: { x: 0, y: 0, width: target.size, height: target.size } });
    console.log(`wrote ${target.file} (${target.size}px)`);
  }
} finally {
  await browser.close();
}
