import type { PowerId } from '@neonfall/core/engine/powers';
import { POWER_COLORS } from '../theme';

/**
 * Draws a power's mark inside one cell. Cells are small and the piece underneath is
 * already a strong colour, so the mark sits on its own dark backing rather than relying
 * on contrast against whatever it happens to land on.
 */
export function drawPowerGlyph(
  ctx: CanvasRenderingContext2D,
  power: PowerId,
  x: number,
  y: number,
  size: number,
): void {
  const inset = size * 0.14;
  const span = size - inset * 2;
  const color = POWER_COLORS[power] ?? '#ffffff';

  ctx.save();
  ctx.translate(x + inset, y + inset);

  ctx.fillStyle = 'rgba(4, 1, 14, 0.62)';
  ctx.beginPath();
  ctx.roundRect(0, 0, span, span, size * 0.18);
  ctx.fill();

  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1.4, size * 0.13);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (power === 'purge') {
    // Two chevrons pointing down, for the rows it takes out underneath.
    for (const offset of [0, span * 0.3]) {
      ctx.beginPath();
      ctx.moveTo(span * 0.22, span * 0.3 + offset);
      ctx.lineTo(span * 0.5, span * 0.54 + offset);
      ctx.lineTo(span * 0.78, span * 0.3 + offset);
      ctx.stroke();
    }
  } else if (power === 'reverse') {
    /*
     * One double headed arrow rather than two crossing ones: at this size a pair of arrows
     * merges into a blob, while a single bar with two heads still reads as a swap.
     */
    const y = span * 0.5;
    const left = span * 0.2;
    const right = span * 0.8;
    const head = span * 0.2;

    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();

    for (const [tip, towards] of [
      [left, left + head],
      [right, right - head],
    ] as const) {
      ctx.beginPath();
      ctx.moveTo(towards, y - head * 0.72);
      ctx.lineTo(tip, y);
      ctx.lineTo(towards, y + head * 0.72);
      ctx.stroke();
    }
  } else if (power === 'blackout') {
    // A struck-through ring: the preview, taken away.
    ctx.beginPath();
    ctx.arc(span * 0.5, span * 0.5, span * 0.26, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(span * 0.28, span * 0.72);
    ctx.lineTo(span * 0.72, span * 0.28);
    ctx.stroke();
  } else if (power === 'haste') {
    // A bolt, for gravity driven harder.
    ctx.beginPath();
    ctx.moveTo(span * 0.58, span * 0.14);
    ctx.lineTo(span * 0.28, span * 0.56);
    ctx.lineTo(span * 0.46, span * 0.56);
    ctx.lineTo(span * 0.4, span * 0.88);
    ctx.lineTo(span * 0.74, span * 0.44);
    ctx.lineTo(span * 0.54, span * 0.44);
    ctx.closePath();
    ctx.fill();
  } else if (power === 'drift') {
    // A chevron shoving left, with the column it displaces standing again at the right.
    ctx.beginPath();
    ctx.moveTo(span * 0.46, span * 0.24);
    ctx.lineTo(span * 0.2, span * 0.5);
    ctx.lineTo(span * 0.46, span * 0.76);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(span * 0.68, span * 0.22);
    ctx.lineTo(span * 0.68, span * 0.78);
    ctx.stroke();
  } else if (power === 'quake') {
    // Three rows knocked out of line with one another.
    const bars = [0.1, -0.08, 0.12];
    bars.forEach((offset, index) => {
      const y = span * (0.3 + index * 0.2);
      const left = span * (0.2 + offset);
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(left + span * 0.48, y);
      ctx.stroke();
    });
  } else if (power === 'cargo') {
    // Four crates stacked two by two, which is exactly what arrives.
    const box = span * 0.26;
    const gap = span * 0.08;
    const origin = (span - box * 2 - gap) / 2;
    for (const row of [0, 1]) {
      for (const column of [0, 1]) {
        ctx.beginPath();
        ctx.roundRect(
          origin + column * (box + gap),
          origin + row * (box + gap),
          box,
          box,
          span * 0.05,
        );
        ctx.fill();
      }
    }
  } else {
    // Eject: a triangle over a bar, for lines pushed over onto someone else.
    ctx.beginPath();
    ctx.moveTo(span * 0.5, span * 0.18);
    ctx.lineTo(span * 0.82, span * 0.58);
    ctx.lineTo(span * 0.18, span * 0.58);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(span * 0.22, span * 0.79);
    ctx.lineTo(span * 0.78, span * 0.79);
    ctx.stroke();
  }

  ctx.restore();
}

/** The countdown, drawn once per charge rather than on every cell it covers. */
export function drawChargeCount(
  ctx: CanvasRenderingContext2D,
  power: PowerId,
  left: number,
  x: number,
  y: number,
  size: number,
): void {
  const radius = size * 0.26;
  ctx.save();
  ctx.fillStyle = POWER_COLORS[power] ?? '#ffffff';
  ctx.beginPath();
  ctx.arc(x + size - radius * 0.7, y + radius * 0.7, radius, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#05010f';
  ctx.font = `700 ${Math.max(7, size * 0.36)}px ui-monospace, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(left), x + size - radius * 0.7, y + radius * 0.78);
  ctx.restore();
}
