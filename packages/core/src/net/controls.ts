import type { InputAction } from '../engine/actions';
import { validateClientInput } from '@neonfall/contract/validators';

export const CONTROL_TYPES = ['keyboard', 'touch', 'gamepad', 'unknown'] as const;
export type ControlType = (typeof CONTROL_TYPES)[number];

export function isControlType(value: unknown): value is ControlType {
  return validateClientInput({ type: 'input', matchId: 'contract-validation', actions: [], controlTypes: [value] });
}

/** Counts gameplay requests, not cleanup releases or the hardware attached to a device. */
export class ControlUsage {
  private counts: Record<ControlType, number> = { keyboard: 0, touch: 0, gamepad: 0, unknown: 0 };
  private dominant: ControlType = 'unknown';

  get controlType(): ControlType {
    return this.dominant;
  }

  record(action: InputAction, type: ControlType = 'unknown'): void {
    if (action === 'softDropStop') return;
    this.counts[type] = Math.min(Number.MAX_SAFE_INTEGER, this.counts[type] + 1);
    // On equal counts the latest action wins, without collecting timestamps.
    if (this.counts[type] >= this.counts[this.dominant]) this.dominant = type;
  }

  reset(): void {
    this.counts = { keyboard: 0, touch: 0, gamepad: 0, unknown: 0 };
    this.dominant = 'unknown';
  }
}
