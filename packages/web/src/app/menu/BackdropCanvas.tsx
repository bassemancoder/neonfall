import { useEffect, useRef, useState } from 'react';
import type { Backdrop } from '@/render/TacticsRenderer';
import { createBackdrop, rendererKindFromSearch } from '@/render/createRenderer';
import { loadSettings, subscribeSettings } from '../persistence';
import { prefersReducedMotion } from '../platform/reducedMotion';

/** The shared floating-piece scene for screens that draw no real-time match. */
export function BackdropCanvas({ className }: { className: string }) {
  const surface = useRef<HTMLCanvasElement>(null);
  const scene = useRef<Backdrop | null>(null);
  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => subscribeSettings(() => setSettings(loadSettings())), []);
  const pieces = settings.backgroundAnimation;
  const collisions = settings.backgroundCollisions;
  const reducedMotion = prefersReducedMotion(settings.reduceMotion);
  const collisionsRef = useRef(collisions);

  // Toggling collisions keeps the drifting scene rather than restarting it. Declared first so a
  // re-created scene below starts with the current choice.
  useEffect(() => {
    collisionsRef.current = collisions;
    scene.current?.setCollisions(collisions);
  }, [collisions]);

  useEffect(() => {
    const canvas = surface.current;
    if (!canvas) return;
    const backdrop = createBackdrop(rendererKindFromSearch(window.location.search));
    backdrop.init(canvas, { reducedMotion, pieces, collisions: collisionsRef.current });
    scene.current = backdrop;
    const observer = new ResizeObserver(() => {
      const rect = canvas.getBoundingClientRect();
      backdrop.resize(rect.width, rect.height, window.devicePixelRatio || 1);
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      backdrop.dispose();
      scene.current = null;
    };
  }, [pieces, reducedMotion]);


  return <canvas ref={surface} className={className} aria-hidden="true" data-backdrop="" />;
}
