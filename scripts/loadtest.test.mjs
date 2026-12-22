import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validatePool, stageHealthy } from './loadtest.mjs';

describe('retained Azure load-test plan', () => {
  it('accepts only the approved resource and stage configuration', () => {
    const config = JSON.parse(readFileSync(new URL('../infra/deploy.json', import.meta.url), 'utf8'));
    expect(validatePool(config).workers).toBe(4);
    expect(() => validatePool({ ...config, loadTest: { ...config.loadTest, workers: 8 } })).toThrow();
    expect(() => validatePool({ ...config, loadTest: { ...config.loadTest, retainResources: false } })).toThrow();
    expect(() => validatePool({ ...config, loadTest: { ...config.loadTest, stageSeconds: 300 } })).toThrow();
    const template = readFileSync(new URL('../infra/loadtest.bicep', import.meta.url), 'utf8');
    expect(template).toContain('defaultOutboundAccess: false');
    expect(template).toContain("deleteOption: 'Detach'");
    expect(template).toContain("access: 'Deny'");
    expect(template).not.toContain('serverfarms');
  });

  it('advances only successful, cleaned-up stages with generator and latency headroom', () => {
    const status = { phase: 'between', stages: [{ success: true, cleanupConfirmed: true, tickRateMin: 60, snapshotP95MaxMs: 80, generatorCpuMax: 25 }] };
    expect(stageHealthy(status)).toBe(true);
    expect(stageHealthy({ ...status, phase: 'stopped' })).toBe(false);
    for (const change of [{ success: false }, { cleanupConfirmed: false }, { tickRateMin: 57 }, { snapshotP95MaxMs: 151 }, { generatorCpuMax: 81 }]) {
      expect(stageHealthy({ phase: 'between', stages: [{ ...status.stages[0], ...change }] })).toBe(false);
    }
  });
});