import type { Renderer, RenderFrame, RendererOptions } from './Renderer';

/**
 * A renderer that draws nothing. It exists to keep the interface honest — anything
 * NullRenderer cannot satisfy is a Canvas assumption that leaked into the contract —
 * and to let replays and benchmarks run headlessly.
 */
export class NullRenderer implements Renderer {
  readonly name = 'null';

  private initialised = false;
  private disposed = false;

  frameCount = 0;
  lastFrame: RenderFrame | null = null;
  size = { width: 0, height: 0, devicePixelRatio: 1 };

  init(_surface: HTMLCanvasElement, _options: RendererOptions): void {
    this.initialised = true;
    this.disposed = false;
  }

  resize(width: number, height: number, devicePixelRatio: number): void {
    this.size = { width, height, devicePixelRatio };
  }

  render(frame: RenderFrame): void {
    if (!this.initialised || this.disposed) return;
    this.frameCount++;
    this.lastFrame = frame;
  }

  dispose(): void {
    this.disposed = true;
    this.initialised = false;
    this.lastFrame = null;
  }
}
