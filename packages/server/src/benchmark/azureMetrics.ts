import { execFile, spawn } from 'node:child_process';

export interface AzureMetricPoint {
  metric: 'CpuPercentage' | 'MemoryPercentage';
  time: string;
  average: number | null;
  maximum: number | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseAzureMetrics(value: unknown): AzureMetricPoint[] {
  if (!record(value) || !Array.isArray(value.value)) throw new Error('Invalid Azure metrics response');
  const points: AzureMetricPoint[] = [];
  for (const metric of value.value) {
    if (!record(metric) || !record(metric.name) || !Array.isArray(metric.timeseries)) throw new Error('Invalid Azure metric');
    const name = metric.name.value;
    if (name !== 'CpuPercentage' && name !== 'MemoryPercentage') continue;
    if (metric.unit !== 'Percent') throw new Error('Unexpected Azure metric units');
    for (const series of metric.timeseries) {
      if (!record(series) || !Array.isArray(series.data)) throw new Error('Invalid Azure series');
      for (const point of series.data) {
        if (!record(point) || typeof point.timeStamp !== 'string' || !Number.isFinite(Date.parse(point.timeStamp))) throw new Error('Invalid Azure timestamp');
        const percent = (value: unknown) => {
          if (value === null || value === undefined) return null;
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new Error('Invalid Azure percentage');
          return value;
        };
        points.push({ metric: name, time: point.timeStamp, average: percent(point.average), maximum: percent(point.maximum) });
      }
    }
  }
  return points;
}

export function azureMetricArgs(app: string, from: string, to: string): string[] {
  if (!/^\/subscriptions\/[0-9a-fA-F-]{36}\/resourceGroups\/[a-zA-Z0-9_-]+\/providers\/Microsoft\.App\/containerApps\/neonfall-s\d{1,2}-[a-z0-9]{1,8}$/.test(app)) {
    throw new Error('Invalid Azure container app resource ID');
  }
  for (const time of [from, to]) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) || !Number.isFinite(Date.parse(time))) throw new Error('Invalid metric time');
  }
  const seconds = (Date.parse(to) - Date.parse(from)) / 1_000;
  if (seconds < 0 || seconds > 1_200) throw new Error('Metric window exceeds 20 minutes');
  return ['monitor', 'metrics', 'list', '--resource', app, '--metric', 'CpuPercentage', 'MemoryPercentage',
    '--interval', 'PT1M', '--aggregation', 'Average', 'Maximum', '--start-time', from, '--end-time', to,
    '--output', 'json', '--only-show-errors'];
}

export async function readAzureMetrics(app: string, from: string, to: string, signal?: AbortSignal) {
  const args = azureMetricArgs(app, from, to);
  signal?.throwIfAborted();
  const output = await new Promise<string>((resolve, reject) => {
    const executable = process.platform === 'win32' ? 'cmd.exe' : 'az';
    const commandArgs = process.platform === 'win32' ? ['/d', '/s', '/c', `az ${args.join(' ')}`] : args;
    const child = spawn(executable, commandArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let stopping = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (error) reject(error); else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const stop = () => {
      if (settled || stopping) return;
      stopping = true;
      if (process.platform === 'win32' && child.pid) {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, (error) => {
          finish(new Error(error ? 'Azure metrics stopped; child process cleanup could not be confirmed' : 'Azure metrics request cancelled or timed out'));
        });
      } else {
        child.kill('SIGKILL');
        finish(new Error('Azure metrics request cancelled or timed out'));
      }
    };
    const timer = setTimeout(stop, 15_000);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 512 * 1024) stop();
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.once('error', () => finish(new Error('Azure metrics unavailable; check Azure CLI installation')));
    child.once('close', (code) => {
      if (!stopping) finish(code === 0 ? undefined : new Error('Azure metrics unavailable; check az login and monitoring read access'));
    });
  });
  const points = parseAzureMetrics(JSON.parse(output) as unknown);
  return { kind: 'azurePlanMetrics', from, to, interval: 'PT1M', points,
    available: points.some((point) => point.average !== null || point.maximum !== null),
    note: 'One shard container app, as a percentage of its own CPU and memory allocation; minute buckets may be delayed or partial. Missing values are not zero (the app may have been scaled to zero). Not used as a realtime stop signal.' };
}