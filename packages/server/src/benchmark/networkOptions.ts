import { parseArgs } from 'node:util';

export interface NetworkOptions {
  target: string;
  origin: string;
  shard: number;
  rooms: number;
  durationSeconds: number;
  matchMode: 'versus' | 'versusWar';
  run: boolean;
  confirmTarget?: string;
  azurePlan?: string;
}

export function isLocalTarget(target: URL): boolean {
  return target.hostname === '127.0.0.1' || target.hostname === 'localhost' || target.hostname === '[::1]';
}

function originUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Expected an absolute HTTP(S) origin'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Expected an HTTP(S) origin without credentials, path, query or fragment');
  }
  return url;
}

export function validateNetworkOptions(options: NetworkOptions): NetworkOptions {
  const target = originUrl(options.target);
  const origin = originUrl(options.origin);
  if (!Number.isInteger(options.shard) || options.shard < 0 || options.shard > 31) throw new Error('Shard must be 0-31');
  if (!Number.isInteger(options.rooms) || options.rooms < 1 || options.rooms > 6) throw new Error('Rooms must be 1-6 (two guest players each)');
  if (!Number.isInteger(options.durationSeconds) || options.durationSeconds < 10 || options.durationSeconds > 900) {
    throw new Error('Duration must be 10-900 seconds, including setup');
  }
  if (!['versus', 'versusWar'].includes(options.matchMode)) throw new Error('Match mode must be versus or war');
  if (typeof options.run !== 'boolean') throw new Error('Explicit execution mode required');
  if (!isLocalTarget(target)) {
    // A remote target must be one of the named site's shard apps: s<shard>-a or s<shard>-b under its host.
    if (target.protocol !== 'https:' || target.port || origin.protocol !== 'https:' || origin.port ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin.hostname) ||
      ![`s${options.shard}-a.${origin.hostname}`, `s${options.shard}-b.${origin.hostname}`].includes(target.hostname)) {
      throw new Error('Remote target must be the selected shard A/B HTTPS origin of the --origin site');
    }
    if (options.run && options.confirmTarget !== target.origin) throw new Error('Remote execution requires --confirm-target matching the exact target origin');
  } else if (!isLocalTarget(origin)) {
    throw new Error('A local target requires a loopback Origin');
  }
  if (options.azurePlan !== undefined) {
    // The container app behind the target origin: s<shard>-<slot> is the app neonfall-s<shard>-<slot>.
    const slot = /^s\d+-([ab])\./.exec(target.hostname)?.[1];
    if (isLocalTarget(target) || !slot || !new RegExp(`^/subscriptions/[0-9a-fA-F-]{36}/resourceGroups/[a-zA-Z0-9_-]+/providers/Microsoft\\.App/containerApps/neonfall-s${options.shard}-${slot}$`).test(options.azurePlan)) {
      throw new Error('Azure metrics must name the container app behind the selected remote shard target');
    }
  }
  return { ...options, target: target.origin, origin: origin.origin };
}

export function parseNetworkOptions(args: string[]): NetworkOptions {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: {
    target: { type: 'string' }, origin: { type: 'string' },
    shard: { type: 'string', default: '0' }, rooms: { type: 'string', default: '1' },
    duration: { type: 'string', default: '180' }, mode: { type: 'string', default: 'war' },
    run: { type: 'boolean', default: false }, 'confirm-target': { type: 'string' },
    'azure-plan': { type: 'string' },
  } });
  if (!values.target) throw new Error('Required: --target=<origin>; dry run unless --run is present');
  if (!values.origin) throw new Error('Required: --origin=<site origin>, e.g. https://neonfall.example.com for its shard apps');
  if (!['war', 'versus'].includes(values.mode)) throw new Error('Mode must be war or versus');
  return validateNetworkOptions({
    target: values.target, origin: values.origin, shard: Number(values.shard), rooms: Number(values.rooms),
    durationSeconds: Number(values.duration), matchMode: values.mode === 'war' ? 'versusWar' : 'versus', run: values.run,
    ...(values['confirm-target'] !== undefined ? { confirmTarget: values['confirm-target'] } : {}),
    ...(values['azure-plan'] !== undefined ? { azurePlan: values['azure-plan'] } : {}),
  });
}