import { NullRenderer } from '../NullRenderer';
import { describeRendererContract } from './rendererContract';

describeRendererContract('NullRenderer', {
  create: () => new NullRenderer(),
  // The contract must hold for a surface the renderer never touches.
  createSurface: () => ({}) as HTMLCanvasElement,
});
