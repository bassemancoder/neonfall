import { Canvas2DRenderer } from './canvas2d/Canvas2DRenderer';
import { Canvas2DBackdrop } from './canvas2d/Canvas2DBackdrop';
import { TacticsCanvas2DRenderer } from './canvas2d/TacticsCanvas2DRenderer';
import { NullRenderer } from './NullRenderer';
import type { Renderer, RendererKind } from './Renderer';
import type { Backdrop, TacticsRenderer } from './TacticsRenderer';

/** The only place that knows which backends exist. */
export function createRenderer(kind: RendererKind = 'canvas2d'): Renderer {
  switch (kind) {
    case 'null':
      return new NullRenderer();
    case 'canvas2d':
    default:
      return new Canvas2DRenderer();
  }
}

export function createTacticsRenderer(kind: RendererKind = 'canvas2d'): TacticsRenderer {
  if (kind === 'null') return { init() {}, resize() {}, render() {}, dispose() {} };
  return new TacticsCanvas2DRenderer();
}

export function createBackdrop(kind: RendererKind = 'canvas2d'): Backdrop {
  if (kind === 'null') return { init() {}, resize() {}, setCollisions() {}, dispose() {} };
  return new Canvas2DBackdrop();
}

export function rendererKindFromSearch(search: string): RendererKind {
  return new URLSearchParams(search).get('renderer') === 'null' ? 'null' : 'canvas2d';
}
