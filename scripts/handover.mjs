import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';

export const HANDOVER_PURPOSE = 'neonfall-handover-v1';
export const HANDOVER_BEGIN_PATH = '/internal/handover/begin';
export const HANDOVER_RELEASE_PATH = '/internal/handover/release';
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** One-shot cold-recovery nonce: the server claims ownership once per distinct value. */
export const RESET_SETTING = 'NEONFALL_HANDOVER_RESET';

const identityKey = (instance) => `${instance.shard}/${instance.instance}`;

/**
 * Both permanent apps of every shard from `shardApps` in infra/deploy.json; mirrors infra/main.bicep.
 * `a` is always the bootstrap app of the pair, `b` its partner.
 */
export function shardPairs({ name, shardLocations, siteHost, shardApps }) {
  if (typeof name !== 'string' || !name || typeof siteHost !== 'string' || !siteHost) {
    throw new Error('Invalid shard pair configuration.');
  }
  const [first, second, extra] = Object.entries(shardApps ?? {});
  const valid = ([instance, role] = [], partner) => /^[a-z0-9]{1,8}$/.test(instance) &&
    typeof role?.bootstrap === 'boolean' && role.pairsWith === partner?.[0];
  if (!first || !second || extra || !valid(first, second) || !valid(second, first) || first[1].bootstrap === second[1].bootstrap) {
    throw new Error('infra/deploy.json shardApps must name exactly two apps that pair with each other, one with bootstrap true.');
  }
  const [bootstrap, partner] = first[1].bootstrap ? [first[0], second[0]] : [second[0], first[0]];
  return Object.freeze(Object.entries(shardLocations).map(([id, region]) => {
    const shard = Number(id);
    const app = (instance) => Object.freeze({
      shard, instance, appName: `${name}-s${shard}-${instance}`, url: `https://s${shard}-${instance}.${siteHost}`,
      partition: `s${shard}`, namespace: ROOM_CODE_ALPHABET, region,
    });
    return Object.freeze({ shard, a: app(bootstrap), b: app(partner) });
  }));
}

export const LOG_ANALYTICS_CATEGORIES = ['ContainerAppConsoleLogs', 'ContainerAppSystemLogs'];

/**
 * The Log Analytics settings infra/main.bicep reads. Retention stays inside the 31 included days and the
 * cap under the 5 GB monthly free ingestion (5 / 31 days), so a full month of capped ingestion costs nothing.
 */
export function assertLogAnalytics(logAnalytics) {
  const { retentionInDays, dailyQuotaGb, categories } = logAnalytics ?? {};
  if (!Number.isInteger(retentionInDays) || retentionInDays < 30 || retentionInDays > 31 ||
    typeof dailyQuotaGb !== 'number' || !(dailyQuotaGb > 0) || dailyQuotaGb > 5 / 31 ||
    !Array.isArray(categories) || categories.length === 0 || new Set(categories).size !== categories.length ||
    categories.some((category) => !LOG_ANALYTICS_CATEGORIES.includes(category)) || Object.keys(logAnalytics).length !== 3) {
    throw new Error('infra/deploy.json logAnalytics must set retentionInDays (30-31), dailyQuotaGb (above 0, at most 5/31) and distinct Container Apps categories.');
  }
  return logAnalytics;
}

/**
 * Every shard container app's size and idle cooldown, which infra/main.bicep reads. Consumption apps pair
 * each 0.25 vCPU with 0.5 GiB; the cooldown is how long an app with no request keeps its replica.
 */
export function assertShardContainer(shardContainer) {
  const { cpu, memory, cooldownSeconds } = shardContainer ?? {};
  if (typeof cpu !== 'number' || !Number.isInteger(cpu * 4) || cpu < 0.25 || cpu > 2 || memory !== `${cpu * 2}Gi` ||
    !Number.isInteger(cooldownSeconds) || cooldownSeconds < 60 || cooldownSeconds > 3600 || Object.keys(shardContainer).length !== 3) {
    throw new Error('infra/deploy.json shardContainer must set cpu (0.25-2 in 0.25 steps), memory (twice the cpu, e.g. "1Gi") and cooldownSeconds (60-3600).');
  }
  return shardContainer;
}

/** The existing registry the shard images are pushed to and pulled from. */
export function assertRegistry(registry) {
  const { name, resourceGroup, repository } = registry ?? {};
  if (typeof name !== 'string' || !/^[a-z0-9]{5,50}$/.test(name) || typeof resourceGroup !== 'string' ||
    !/^[\w.()-]{1,90}$/.test(resourceGroup) || typeof repository !== 'string' || !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(repository) ||
    Object.keys(registry).length !== 3) {
    throw new Error('infra/deploy.json registry must set the registry name, its resourceGroup and an image repository.');
  }
  return registry;
}

/** The operations workbook settings infra/dashboard/dashboard.bicep reads from infra/dashboard/dashboard.json. */
export function assertDashboard(dashboard) {
  const displayName = dashboard?.displayName;
  if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 128 || Object.keys(dashboard).length !== 1) {
    throw new Error('infra/dashboard/dashboard.json must set only a displayName (1-128 characters).');
  }
  return dashboard;
}

export const TOURNAMENT_SLOT_IDS = Object.freeze(['jst', 'jst22', 'utc', 'utc22', 'est', 'est22']);
export const TOURNAMENT_DEPLOY_GUARD_MS = 20 * 60_000;

/**
 * The slot-to-shard map infra/main.bicep turns into NEONFALL_TOURNAMENT_SLOTS. Every slot must name
 * a deployed shard, or its tournament would never run.
 */
export function tournamentSlotsSetting(tournamentSlots, shardLocations) {
  const entries = Object.entries(tournamentSlots ?? {});
  if (entries.length !== TOURNAMENT_SLOT_IDS.length ||
    entries.some(([slot, shard]) => !TOURNAMENT_SLOT_IDS.includes(slot) || !Number.isInteger(shard) || !(String(shard) in shardLocations))) {
    throw new Error('infra/deploy.json tournamentSlots must map jst, jst22, utc, utc22, est and est22 each to a deployed shard id.');
  }
  return TOURNAMENT_SLOT_IDS.map((slot) => `${slot}=${tournamentSlots[slot]}`).join(',');
}

/** Cold recovery may ignore an unreadable process; healthy processes retain the tournament guard. */
export function shouldReadTournamentCatalog(app, cold) {
  return app?.state === 'Running' && (!cold || app.health !== null);
}

/**
 * A reason to refuse a deploy while a shard hosts a running tournament or one about to start.
 * With `nextHosts` (the slot-to-shard map being deployed), a tournament whose host this deploy
 * moves (for example off a removed shard) blocks too, whichever shard's catalog lists it.
 */
export function tournamentDeployBlock(catalog, shard, now, { guardMs = TOURNAMENT_DEPLOY_GUARD_MS, nextHosts } = {}) {
  for (const summary of catalog?.tournaments ?? []) {
    const moving = nextHosts !== undefined && summary.slot in nextHosts && nextHosts[summary.slot] !== summary.hostShard;
    if (summary.hostShard !== shard && !moving) continue;
    const where = moving ? `shard ${summary.hostShard}, which this deploy moves to shard ${nextHosts[summary.slot]}` : `shard ${summary.hostShard}`;
    if (summary.status === 'running') return `Tournament ${summary.id} is running on ${where}. Deploy after it finishes.`;
    if ((summary.status === 'registration' || summary.status === 'scheduled') &&
      now >= summary.startsAt - guardMs && now < summary.startsAt + 5 * 60_000) {
      return `Tournament ${summary.id} starts at ${new Date(summary.startsAt).toISOString()} on ${where}. Deploy after it finishes.`;
    }
  }
  return null;
}

/** The deployed Bicep outputs must describe exactly the pairs this script derived. */
export function assertShardInstances(pairs, deployed) {
  const describe = (list) => JSON.stringify(list
    .map(({ shard, instance, appName, url, partition, namespace, region }) => ({ shard, instance, appName, url, partition, namespace, region }))
    .sort((left, right) => identityKey(left).localeCompare(identityKey(right))));
  if (!Array.isArray(deployed) || describe(deployed) !== describe(pairs.flatMap(({ a, b }) => [a, b]))) {
    throw new Error('The deployed shard apps do not match infra/deploy.json. Run a full deployment.');
  }
}

/**
 * `app` is `{ state, health }` with the container app's running status ("Running", "Stopped"), or "missing".
 * A running app may have no replica; reading its health is what wakes it.
 */
export function appRole(app, instance) {
  if (!app || app.state === 'missing') return 'missing';
  if (app.state === 'Stopped') return 'stopped';
  if (app.state !== 'Running') return 'unknown';
  const { health } = app;
  if (healthIdentityMatches(health, instance)) {
    if (health.state === 'ready' && health.accepting === true && health.ready !== false) return 'active';
    // A warming process may be reclaiming ownership after a restart; wait instead of guessing.
    return ['standby', 'drained'].includes(health.state) ? 'idle' : 'unknown';
  }
  if (health?.ok === true && health.shard === instance.shard && health.instance === undefined) return 'legacy';
  return 'unknown';
}

/**
 * Handover when exactly one app is an active owner: start the other, transfer, stop the old one.
 * Otherwise (first switch, or --cold) deploy A in place, accepting downtime.
 */
export function planShardRollout(pair, apps, { cold = false } = {}) {
  const roleA = appRole(apps.get(pair.a.appName), pair.a);
  const roleB = appRole(apps.get(pair.b.appName), pair.b);
  const roles = { [pair.a.instance]: roleA, [pair.b.instance]: roleB };
  if (cold) return Object.freeze({ mode: 'cold', shard: pair.shard, target: pair.a, other: pair.b, roles });
  if (roleA === 'active' && roleB === 'active') {
    throw new Error(`Shard ${pair.shard} has two active owners. Run npm run deploy -- --cold to reset it.`);
  }
  if (roleA === 'active') return Object.freeze({ mode: 'handover', shard: pair.shard, source: pair.a, target: pair.b, roles });
  if (roleB === 'active') return Object.freeze({ mode: 'handover', shard: pair.shard, source: pair.b, target: pair.a, roles });
  for (const [instance, role] of [[pair.a, roleA], [pair.b, roleB]]) {
    if (role === 'unknown') {
      throw new Error(`${instance.appName} is running but reports no settled owner state. Retry shortly, or run npm run deploy -- --cold to accept downtime.`);
    }
  }
  return Object.freeze({ mode: 'cold', shard: pair.shard, target: pair.a, other: pair.b, roles });
}

/**
 * Browser map: the active app as each shard's URL, both apps as instances, every origin in the CSP.
 * Shards sleep with no replica while idle, so browsers wake them before short-deadline calls.
 */
export function shardMap(pairs, active) {
  const shards = pairs.map(({ shard, a, b }) => {
    const owner = active.get(shard);
    if (owner !== a && owner !== b) throw new Error(`Shard ${shard} has no resolved active app.`);
    return Object.freeze({
      id: shard, url: owner.url, region: owner.region, accepting: true, sleeps: true,
      instances: [a, b].map(({ instance, url, partition, namespace }) => ({ instance, url, partition, namespace })),
    });
  });
  return Object.freeze({ shards: Object.freeze(shards), origins: Object.freeze(pairs.flatMap(({ a, b }) => [a.url, b.url])) });
}

/** The published map must name every shard's active app, and the CSP must allow every app. */
export async function verifyPublishedShardMap(siteUrl, map, { fetcher = fetch, requestTimeoutMs = 10_000 } = {}) {
  const response = await fetcher(new URL('/shards.json', siteUrl), {
    method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!response.ok) throw new Error(`Cannot read the published shard map (HTTP ${response.status}).`);
  let published;
  try { published = await response.json(); } catch { throw new Error('The published shard map is not JSON.'); }
  const shards = Array.isArray(published?.shards) ? published.shards : [];
  if (map.shards.some((shard) => !shards.some((entry) => entry?.id === shard.id && entry.url === shard.url && entry.region === shard.region &&
      entry.sleeps === shard.sleeps && JSON.stringify(entry.instances) === JSON.stringify(shard.instances)))) {
    throw new Error('The published shard map does not name the new active apps yet.');
  }
  const page = await fetcher(siteUrl, {
    method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const policy = page.headers?.get('content-security-policy') ?? '';
  const connect = policy.split(';').map((directive) => directive.trim().split(/\s+/))
    .find(([name]) => name === 'connect-src')?.slice(1) ?? [];
  if (!page.ok || !map.origins.every((origin) => connect.includes(origin) && connect.includes(origin.replace(/^https:/, 'wss:')))) {
    throw new Error('The published CSP does not permit every shard app HTTP and WebSocket origin.');
  }
  return true;
}

export function handoverId() {
  return randomUUID();
}

function hmacKey(secret) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    throw new Error('AUTH_SESSION_SECRET must be a 32-byte base64url key for handover authentication.');
  }
  const sessionKey = Buffer.from(secret, 'base64url');
  if (sessionKey.byteLength !== 32) throw new Error('AUTH_SESSION_SECRET must be a 32-byte base64url key for handover authentication.');
  return Buffer.from(hkdfSync('sha256', sessionKey, Buffer.alloc(0), HANDOVER_PURPOSE, 32));
}

function canonicalRequest({ method, path, issuedAt, nonce, body }) {
  if (!/^[A-Z]+$/.test(method) || !path.startsWith('/') || path.includes('\n') ||
    !Number.isSafeInteger(issuedAt) || issuedAt < 0 || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{16,96}$/.test(nonce)) {
    throw new Error('Invalid handover request signing fields.');
  }
  const serializedBody = typeof body === 'string' ? body : JSON.stringify(body);
  if (typeof serializedBody !== 'string') throw new Error('Handover request body is not serializable.');
  return { serializedBody, canonical: `${method}\n${path}\n${issuedAt}\n${nonce}\n${serializedBody}` };
}

/** The server peer must use this same isolated HKDF purpose and canonical request format. */
export function signHandoverRequest(secret, request) {
  const { serializedBody, canonical } = canonicalRequest(request);
  const signature = createHmac('sha256', hmacKey(secret)).update(canonical).digest('base64url');
  return Object.freeze({
    body: serializedBody,
    headers: Object.freeze({
      'content-type': 'application/json',
      'x-neonfall-handover-time': String(request.issuedAt),
      'x-neonfall-handover-nonce': request.nonce,
      'x-neonfall-handover-signature': signature,
    }),
  });
}

export function verifyHandoverSignature(secret, request, signature) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
  const expected = Buffer.from(signHandoverRequest(secret, request).headers['x-neonfall-handover-signature']);
  const supplied = Buffer.from(signature);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function healthIdentityMatches(health, instance) {
  return health?.ok === true && health.shard === instance.shard && health.instance === instance.instance &&
    health.partition === instance.partition && typeof health.generation === 'string' && health.generation.length > 0;
}

export function assertHandoverSourceHealth(health, source) {
  if (!healthIdentityMatches(health, source) || health.state !== 'ready' || health.accepting !== true || health.ready === false) {
    throw new Error(`Source ${identityKey(source)} is not a ready owner with its configured identity; refusing the handover.`);
  }
  return health.generation;
}

export function assertHandoverTargetStandby(health, target, generation, expectedVersion) {
  if (!healthIdentityMatches(health, target) || (generation !== null && health.generation !== generation) ||
    health.version !== expectedVersion ||
    !['warming', 'standby'].includes(health.state) || health.accepting !== false || health.ready === true) {
    throw new Error(`Target ${identityKey(target)} is not the expected held build and generation.`);
  }
  return health.generation;
}

export function handoverHealthComplete(sourceHealth, targetHealth, { source, target, sourceGeneration, targetGeneration, handoffId: id, expectedVersion }) {
  const sourceDrained = healthIdentityMatches(sourceHealth, source) && sourceHealth.generation === sourceGeneration &&
    sourceHealth.state === 'drained' && sourceHealth.accepting === false && sourceHealth.handoffId === id &&
    sourceHealth.successor?.instance === target.instance && sourceHealth.successor?.generation === targetGeneration;
  const targetReady = healthIdentityMatches(targetHealth, target) && targetHealth.generation === targetGeneration &&
    targetHealth.version === expectedVersion && targetHealth.state === 'ready' && targetHealth.accepting === true &&
    targetHealth.ready !== false && targetHealth.handoffId === id;
  return sourceDrained && targetReady;
}

function handoverReleasePending(sourceHealth, targetHealth, { source, target, sourceGeneration, targetGeneration, handoffId: id, expectedVersion }) {
  const sourceHeld = healthIdentityMatches(sourceHealth, source) && sourceHealth.generation === sourceGeneration &&
    sourceHealth.state === 'handoff' && sourceHealth.accepting === false && sourceHealth.handoffId === id &&
    sourceHealth.successor?.instance === target.instance && sourceHealth.successor?.generation === targetGeneration;
  const targetRestored = healthIdentityMatches(targetHealth, target) && targetHealth.generation === targetGeneration &&
    targetHealth.version === expectedVersion && targetHealth.state === 'ready' && targetHealth.accepting === false &&
    targetHealth.ready !== false && targetHealth.handoffId === id;
  return sourceHeld && targetRestored;
}

export function assertActiveFleetHealth(health, instance, clientProtocolVersion, expectedVersion = null) {
  if (!healthIdentityMatches(health, instance) || health.state !== 'ready' || health.accepting !== true || health.ready === false) {
    throw new Error(`Required active instance ${identityKey(instance)} is not ready with its configured identity.`);
  }
  if (expectedVersion !== null && health.version !== expectedVersion) {
    throw new Error(`Active target ${identityKey(instance)} must serve ${expectedVersion}, not ${health.version}.`);
  }
  if (!Number.isInteger(health.minProtocolVersion) || !Number.isInteger(health.protocolVersion) ||
    health.minProtocolVersion > clientProtocolVersion || health.protocolVersion < clientProtocolVersion) {
    throw new Error(`Active instance ${identityKey(instance)} does not support client protocol ${clientProtocolVersion}.`);
  }
  return true;
}

async function fetchHealth(instance, fetcher, requestTimeoutMs) {
  const response = await fetcher(`${instance.url}/health`, {
    method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Begin exactly one peer-owned transfer and return only after both matching terminal receipts. */
export async function beginAndWaitForHandover({
  source, target, sourceGeneration, targetGeneration, expectedVersion, secret, id = handoverId(),
  fetcher = fetch, wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now = Date.now, timeoutMs = 600_000, intervalMs = 2_000, requestTimeoutMs = 10_000,
  nonce = () => randomUUID().replaceAll('-', ''),
}) {
  const payload = {
    handoffId: id,
    source: { shard: source.shard, instance: source.instance, partition: source.partition, generation: sourceGeneration, url: source.url },
    target: { shard: target.shard, instance: target.instance, partition: target.partition, generation: targetGeneration, url: target.url },
  };
  const deadline = now() + timeoutMs;
  for (;;) {
    const signed = signHandoverRequest(secret, {
      method: 'POST', path: HANDOVER_BEGIN_PATH, issuedAt: now(), nonce: nonce(), body: payload,
    });
    let started;
    let healths;
    try {
      started = await fetcher(`${target.url}${HANDOVER_BEGIN_PATH}`, {
        method: 'POST', headers: signed.headers, body: signed.body, cache: 'no-store', redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (started.status === 409) {
        healths = [await fetchHealth(source, fetcher, requestTimeoutMs), await fetchHealth(target, fetcher, requestTimeoutMs)];
      }
    } catch (error) {
      // The target accepts a repeated begin for its bound job, so a lost request or reply is safe to resend.
      const transport = error instanceof Error ? error.message : String(error);
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error(`Target handover begin was not reachable before timeout (${transport}).`);
      await wait(Math.min(intervalMs, remaining));
      continue;
    }
    if (started.status === 409) {
      const [sourceHealth, targetHealth] = healths;
      if (assertHandoverSourceHealth(sourceHealth, source) !== sourceGeneration) throw new Error('Source generation changed before handover.');
      assertHandoverTargetStandby(targetHealth, target, targetGeneration, expectedVersion);
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error('Target process lease did not become available before timeout.');
      await wait(Math.min(intervalMs, remaining));
      continue;
    }
    if (started.status !== 202) throw new Error(`Target handover begin must return HTTP 202 (received ${started.status}).`);
    let beginReply;
    try { beginReply = await started.json(); }
    catch { throw new Error('Target handover begin returned an invalid HTTP 202 response.'); }
    if (beginReply?.status !== 'accepted') throw new Error('Target handover begin did not return the accepted status.');
    break;
  }

  let observed = 'no matching source/target health receipts';
  for (;;) {
    try {
      const [sourceHealth, targetHealth] = await Promise.all([
        fetchHealth(source, fetcher, requestTimeoutMs), fetchHealth(target, fetcher, requestTimeoutMs),
      ]);
      observed = `source=${sourceHealth.state}/${sourceHealth.generation} target=${targetHealth.state}/${targetHealth.generation}`;
      if (handoverHealthComplete(sourceHealth, targetHealth, {
        source, target, sourceGeneration, targetGeneration, handoffId: id, expectedVersion,
      })) {
        return Object.freeze({ handoffId: id, sourceGeneration, targetGeneration, expectedVersion, sourceHealth, targetHealth });
      }
      if (handoverReleasePending(sourceHealth, targetHealth, {
        source, target, sourceGeneration, targetGeneration, handoffId: id, expectedVersion,
      })) {
        const signed = signHandoverRequest(secret, {
          method: 'POST', path: HANDOVER_RELEASE_PATH, issuedAt: now(), nonce: nonce(), body: payload,
        });
        const released = await fetcher(`${source.url}${HANDOVER_RELEASE_PATH}`, {
          method: 'POST', headers: signed.headers, body: signed.body, cache: 'no-store', redirect: 'error',
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        if (released.status !== 202) throw new Error(`Source handover release must return HTTP 202 (received ${released.status}).`);
      }
    } catch (error) {
      observed = error instanceof Error ? error.message : String(error);
    }
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error(`Handover ${id} did not reach matching drained/ready health before timeout (${observed}).`);
    await wait(Math.min(intervalMs, remaining));
  }
}
