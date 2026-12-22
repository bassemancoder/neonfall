import type { ControlType } from '@neonfall/core/net';

export function gestureControlType(event: { type: string; pointerType?: string }): ControlType {
  return event.pointerType === 'touch' || event.type.startsWith('touch') ? 'touch' : 'unknown';
}
