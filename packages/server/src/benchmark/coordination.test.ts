import { describe, expect, it } from 'vitest';
import { Coordination } from './coordination';

function setup() {
  let now = 1_000;
  const pool = new Coordination(() => now, 1_000);
  for (let id = 0; id < 4; id++) pool.hello(id, `203.0.113.${id + 1}`);
  const tick = () => { now += 1_000; for (let id = 0; id < 4; id++) pool.heartbeat(id); };
  return { pool, tick, advance: (ms: number) => { now += ms; } };
}

describe('bounded distributed coordination', () => {
  it('requires distinct worker IPs and serializes creation with exact receipts', () => {
    const { pool, tick } = setup();
    expect(() => pool.hello(0, '203.0.113.2')).toThrow();
    pool.advance();
    expect(pool.acquire(0)).toBe(true);
    expect(pool.acquire(1)).toBe(false);
    expect(() => pool.created(1, 'AAAAAA')).toThrow();
    pool.created(0, 'AAAAAA');
    expect(pool.acquire(1)).toBe(false);
    tick();
    expect(pool.acquire(1)).toBe(true);
    expect(() => pool.created(1, 'AAAAAA')).toThrow();
  });

  it('starts measurement only after every assigned room and worker is ready, then waits for cleanup', () => {
    const { pool, tick } = setup();
    for (const games of [12, 16, 20, 24]) {
      pool.advance();
      expect(pool.view().roomsPerWorker).toBe(games / 4);
      for (let id = 0; id < 4; id++) {
        for (let room = 0; room < games / 4; room++) {
          tick();
          expect(pool.acquire(id)).toBe(true);
          pool.created(id, `AAA${'ABCD'[id]}A${'ABCDEF'[room]}`);
        }
        pool.ready(id);
        expect(pool.phase).toBe(id === 3 ? 'measuring' : 'creating');
      }
      expect(pool.view().remainingMs).toBe(1_000);
      tick();
      expect(pool.phase).toBe('draining');
      for (let id = 0; id < 4; id++) pool.done(id, { ok: true });
      expect(pool.phase).toBe('between');
      pool.inventory(0);
    }
    expect(pool.results).toHaveLength(4);
    pool.advance();
    expect(pool.phase).toBe('finished');
  });

  it('stops on lost workers or an unexplained room count instead of disabling the inventory guard', () => {
    const first = setup();
    first.pool.advance();
    first.advance(15_001);
    first.pool.check();
    expect(first.pool.failure).toBe('Worker lease expired');
    const second = setup();
    second.pool.advance();
    second.pool.acquire(0);
    second.pool.inventory(1);
    expect(second.pool.failure).toBeNull();
    second.pool.created(0, 'AAAAAA');
    second.pool.inventory(2);
    expect(second.pool.failure).toBe('Unexpected target room inventory');
  });

  it('keeps a passed stage intact when the next stage ends early and publishes failed results', () => {
    const { pool, tick } = setup();
    pool.advance();
    for (let id = 0; id < 4; id++) {
      for (let room = 0; room < 3; room++) {
        tick(); pool.acquire(id); pool.created(id, `AAA${'ABCD'[id]}A${'ABC'[room]}`);
      }
      pool.ready(id);
    }
    tick();
    for (let id = 0; id < 4; id++) pool.done(id, null);
    for (let id = 0; id < 4; id++) pool.recordResult(id, 0, { success: true });
    const passed = structuredClone(pool.results[0]);
    pool.advance();
    pool.done(0, null);
    expect(pool.failure).toBe('Worker ended before the stage deadline');
    pool.recordResult(0, 1, { success: false });
    expect(pool.results[0]).toEqual(passed);
    expect(() => pool.recordResult(0, 0, { success: false })).toThrow('Stale stage');
    expect(pool.results[0]).toEqual(passed);
  });
});