import type { ReduceMotion } from '@/input/settings';

export function prefersReducedMotion(setting: ReduceMotion): boolean {
  if (setting !== 'system') return setting === 'on';
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
