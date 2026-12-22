import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, execFile } from 'node:child_process';
import { azureMetricArgs, parseAzureMetrics, readAzureMetrics } from './azureMetrics';
import { parseNetworkOptions } from './networkOptions';

const plan = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/neonfall-rg/providers/Microsoft.App/containerApps/neonfall-s1-a';
const from = '2026-10-02T12:00:00.000Z';
const to = '2026-10-02T12:10:00.000Z';

vi.mock('node:child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

function cli() {
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

describe('read-only Azure plan metrics', () => {
  it('reads JSON from a bounded child and never returns stderr or credentials', async () => {
    const child = cli();
    const result = readAzureMetrics(plan, from, to);
    child.stderr.write('private diagnostic');
    child.stdout.write(JSON.stringify({ value: [] }));
    child.emit('close', 0);
    expect(await result).toMatchObject({ available: false, points: [] });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('stops its own Azure process tree when a metric read times out', async () => {
    vi.useFakeTimers();
    const child = cli();
    const result = readAzureMetrics(plan, from, to);
    const rejected = expect(result).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(15_000);
    if (process.platform === 'win32') {
      expect(execFile).toHaveBeenCalledWith('taskkill', ['/PID', '12345', '/T', '/F'], expect.any(Object), expect.any(Function));
      const callback = vi.mocked(execFile).mock.calls[0][3] as unknown as (error: Error | null) => void;
      callback(null);
    } else expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not launch Azure CLI for an already cancelled read', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(readAzureMetrics(plan, from, to, abort.signal)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('constructs only a bounded read of plan CPU and memory at minute resolution', () => {
    expect(azureMetricArgs(plan, from, to)).toEqual(['monitor', 'metrics', 'list', '--resource', plan,
      '--metric', 'CpuPercentage', 'MemoryPercentage', '--interval', 'PT1M', '--aggregation', 'Average', 'Maximum',
      '--start-time', from, '--end-time', to, '--output', 'json', '--only-show-errors']);
    expect(() => azureMetricArgs(`${plan}&echo-secret`, from, to)).toThrow();
    expect(() => azureMetricArgs(plan, from, '2026-10-02T13:00:00.000Z')).toThrow();
    expect(() => azureMetricArgs(plan, 'invalid', to)).toThrow();
  });

  it('keeps absent datapoints unknown rather than treating them as zero CPU', () => {
    expect(parseAzureMetrics({ value: [{ name: { value: 'CpuPercentage' }, unit: 'Percent', timeseries: [{ data: [
      { timeStamp: from, average: 12.5, maximum: 35 }, { timeStamp: to, average: null },
    ] }] }] })).toEqual([
      { metric: 'CpuPercentage', time: from, average: 12.5, maximum: 35 },
      { metric: 'CpuPercentage', time: to, average: null, maximum: null },
    ]);
    expect(parseAzureMetrics({ value: [] })).toEqual([]);
    expect(() => parseAzureMetrics({ value: [{ name: { value: 'CpuPercentage' }, unit: 'Count', timeseries: [] }] })).toThrow();
  });

  it('binds optional metrics to the selected remote shard app, never a local dry run target', () => {
    const site = '--origin=https://neonfall.example.com';
    const args = ['--target=https://s1-a.neonfall.example.com', site, '--shard=1', `--azure-plan=${plan}`];
    expect(parseNetworkOptions(args)).toMatchObject({ run: false, azurePlan: plan });
    expect(() => parseNetworkOptions([...args, '--shard=0'])).toThrow();
    expect(() => parseNetworkOptions(['--target=https://s1-b.neonfall.example.com', site, '--shard=1', `--azure-plan=${plan}`])).toThrow();
    expect(() => parseNetworkOptions(['--target=https://s1-a.neonfall.example.com', site, '--shard=1',
      '--azure-plan=/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/neonfall-rg/providers/Microsoft.Web/serverfarms/neonfall-plan-s1'])).toThrow();
    expect(() => parseNetworkOptions(['--target=http://127.0.0.1:55321', '--origin=http://127.0.0.1:55322', `--azure-plan=${plan}`])).toThrow();
  });
});