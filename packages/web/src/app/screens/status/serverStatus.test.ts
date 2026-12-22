import { describe, expect, it } from 'vitest';
import type { SlotStatus } from '@/net/shards';
import { formatPing, formatUptime, slotStatusLabel } from './serverStatus';

const slot = (override: Partial<SlotStatus>): SlotStatus => ({
  instance: 'a', url: 'https://s0-a.example', mapped: true, reachable: true, active: false, compatible: true, rtt: 12, ...override,
});

describe('server status labels', () => {
  it('names every slot state', () => {
    expect(slotStatusLabel(slot({ active: true, state: 'ready' }))).toEqual({ label: 'Active', tone: 'good' });
    expect(slotStatusLabel(slot({ active: true }))).toEqual({ label: 'Active', tone: 'good' });
    expect(slotStatusLabel(slot({ state: 'standby' })).label).toBe('Standby');
    expect(slotStatusLabel(slot({ state: 'drained' })).label).toBe('Drained');
    expect(slotStatusLabel(slot({ state: 'warming' })).label).toBe('Warming up');
    expect(slotStatusLabel(slot({ state: 'restoring' })).label).toBe('Restoring');
    expect(slotStatusLabel(slot({ state: 'handoff' })).label).toBe('Handing over');
    expect(slotStatusLabel(slot({ accepting: false }))).toEqual({ label: 'Not accepting', tone: 'warn' });
    expect(slotStatusLabel(slot({ state: 'ready' }))).toEqual({ label: 'Not ready', tone: 'warn' });
  });

  it('puts unreachable and incompatible slots ahead of their state', () => {
    expect(slotStatusLabel(slot({ reachable: false, state: 'ready' }))).toEqual({ label: 'Not reachable', tone: 'bad' });
    expect(slotStatusLabel(slot({ compatible: false, active: true }))).toEqual({ label: 'Incompatible', tone: 'bad' });
  });

  it('formats ping in whole milliseconds', () => {
    expect(formatPing(null)).toBe('—');
    expect(formatPing(41.6)).toBe('42 ms');
  });

  it('formats uptime with its two largest units', () => {
    expect(formatUptime(0)).toBe('0s');
    expect(formatUptime(45.9)).toBe('45s');
    expect(formatUptime(60)).toBe('1m 0s');
    expect(formatUptime(5 * 60 + 12)).toBe('5m 12s');
    expect(formatUptime(3 * 3_600 + 7 * 60 + 5)).toBe('3h 7m');
    expect(formatUptime(2 * 86_400)).toBe('2d 0h');
    expect(formatUptime(2 * 86_400 + 3 * 3_600 + 59 * 60)).toBe('2d 3h');
  });
});
