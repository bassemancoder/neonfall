import type { SlotStatus } from '@/net/shards';

export type SlotTone = 'good' | 'idle' | 'warn' | 'bad';

const STATE_LABELS: Record<NonNullable<SlotStatus['state']>, { label: string; tone: SlotTone }> = {
  ready: { label: 'Active', tone: 'good' },
  standby: { label: 'Standby', tone: 'idle' },
  drained: { label: 'Drained', tone: 'idle' },
  warming: { label: 'Warming up', tone: 'warn' },
  restoring: { label: 'Restoring', tone: 'warn' },
  handoff: { label: 'Handing over', tone: 'warn' },
};

export function slotStatusLabel(slot: SlotStatus): { label: string; tone: SlotTone } {
  if (!slot.reachable) return { label: 'Not reachable', tone: 'bad' };
  if (!slot.compatible) return { label: 'Incompatible', tone: 'bad' };
  if (slot.active) return STATE_LABELS.ready;
  if (slot.state && slot.state !== 'ready') return STATE_LABELS[slot.state];
  return { label: slot.accepting === false ? 'Not accepting' : 'Not ready', tone: 'warn' };
}

export function formatPing(rtt: number | null): string {
  return rtt === null ? '—' : `${Math.round(rtt)} ms`;
}

/** The two largest units, such as `2d 3h` or `5m 12s`. */
export function formatUptime(seconds: number): string {
  const units = [['d', 86_400], ['h', 3_600], ['m', 60], ['s', 1]] as const;
  let remaining = Math.max(0, Math.floor(seconds));
  const parts: string[] = [];
  for (const [label, size] of units) {
    const value = Math.floor(remaining / size);
    remaining -= value * size;
    if (parts.length > 0 || value > 0 || size === 1) parts.push(`${value}${label}`);
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}
