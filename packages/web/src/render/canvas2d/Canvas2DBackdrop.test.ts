import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundView } from './background';
import { Canvas2DBackdrop } from './Canvas2DBackdrop';

function surface(): HTMLCanvasElement {
  const context = { setTransform: vi.fn() } as unknown as CanvasRenderingContext2D;
  return { width: 0, height: 0, getContext: () => context } as unknown as HTMLCanvasElement;
}

describe('Canvas2DBackdrop', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    { reducedMotion: false, pieces: true, animates: true },
    { reducedMotion: true, pieces: true, animates: false },
    { reducedMotion: false, pieces: false, animates: false },
  ])('runs a frame loop only when pieces drift: %o', ({ reducedMotion, pieces, animates }) => {
    const frame = vi.fn(() => 1);
    vi.stubGlobal('requestAnimationFrame', frame);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.spyOn(BackgroundView.prototype, 'configure').mockImplementation(() => undefined);
    const render = vi.spyOn(BackgroundView.prototype, 'render').mockImplementation(() => undefined);
    const backdrop = new Canvas2DBackdrop();
    backdrop.init(surface(), { reducedMotion, pieces, collisions: true });
    backdrop.resize(390, 844, 2);
    expect(frame).toHaveBeenCalledTimes(animates ? 1 : 0);
    expect(render).toHaveBeenCalledOnce();
    expect(render.mock.calls[0]![2]).toBe(reducedMotion);
    expect(render.mock.calls[0]![4]).toBe(pieces);
    expect(render.mock.calls[0]![5]).toBe(true);
    backdrop.dispose();
  });

  it('switches collisions in place without restarting the scene', () => {
    const ticks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => ticks.push(callback)));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.spyOn(BackgroundView.prototype, 'configure').mockImplementation(() => undefined);
    const dispose = vi.spyOn(BackgroundView.prototype, 'dispose');
    const render = vi.spyOn(BackgroundView.prototype, 'render').mockImplementation(() => undefined);
    const backdrop = new Canvas2DBackdrop();
    backdrop.init(surface(), { reducedMotion: false, pieces: true, collisions: false });
    backdrop.resize(390, 844, 2);
    expect(render.mock.calls.at(-1)![5]).toBe(false);
    backdrop.setCollisions(true);
    ticks.shift()!(16);
    expect(render.mock.calls.at(-1)![5]).toBe(true);
    expect(dispose).not.toHaveBeenCalled();
    backdrop.dispose();
  });
});
