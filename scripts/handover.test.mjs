import { readFileSync } from 'node:fs';
import { hkdfSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ROOM_CODE_ALPHABET as CORE_ALPHABET } from '../packages/core/src/net/roomCode.ts';
import { handoverEnvironmentFrom } from '../packages/server/src/handover/HandoverCoordinator.ts';
import { signHandoverRequest as serverSignHandoverRequest } from '../packages/server/src/handover/protocol.ts';
import {
  ROOM_CODE_ALPHABET, appRole, assertActiveFleetHealth, assertHandoverSourceHealth, assertHandoverTargetStandby,
  assertShardInstances, assertLogAnalytics, assertRegistry, assertShardContainer, beginAndWaitForHandover, handoverHealthComplete, planShardRollout,
  shardMap, shardPairs, shouldReadTournamentCatalog, signHandoverRequest, tournamentDeployBlock, tournamentSlotsSetting, verifyHandoverSignature, verifyPublishedShardMap,
} from './handover.mjs';
import { tournamentHostsFrom } from '../packages/server/src/tournaments/config.ts';

const secret = Buffer.alloc(32, 7).toString('base64url');
const deployTarget = JSON.parse(readFileSync(new URL('../infra/deploy.json', import.meta.url), 'utf8'));
const pairs = shardPairs({
  name: 'neonfall', shardLocations: { 0: 'canadacentral', 1: 'westeurope' }, siteHost: 'neonfall.example.com',
  shardApps: deployTarget.shardApps,
});
const [s0, s1] = pairs;

function response(status, body = null) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function health(instance, overrides = {}) {
  return {
    ok: true, shard: instance.shard, instance: instance.instance, partition: instance.partition,
    generation: `${instance.instance}-gen`, state: 'ready', accepting: true, version: 'new-sha',
    minProtocolVersion: 17, protocolVersion: 18, ...overrides,
  };
}

const running = (value) => ({ state: 'Running', health: value });
const apps = (entries) => new Map(entries);

function evidence(source, target, id, sourceGeneration, targetGeneration, version = 'new-sha') {
  return {
    sourceHealth: health(source, {
      generation: sourceGeneration, state: 'drained', accepting: false, handoffId: id,
      successor: { instance: target.instance, generation: targetGeneration },
    }),
    targetHealth: health(target, { generation: targetGeneration, handoffId: id, version }),
  };
}

describe('permanent A/B shard apps', () => {
  it('declares the A/B pair in infra/deploy.json and rejects a broken pairing', () => {
    expect(deployTarget.shardApps).toEqual({
      a: { bootstrap: true, pairsWith: 'b' },
      b: { bootstrap: false, pairsWith: 'a' },
    });
    const derive = (shardApps) => shardPairs({ name: 'neonfall', shardLocations: { 0: 'canadacentral' }, siteHost: 'x.example', shardApps });
    expect(derive({ b: { bootstrap: false, pairsWith: 'a' }, a: { bootstrap: true, pairsWith: 'b' } })[0].a.instance).toBe('a');
    for (const broken of [
      undefined,
      { a: { bootstrap: true, pairsWith: 'b' } },
      { a: { bootstrap: true, pairsWith: 'b' }, b: { bootstrap: true, pairsWith: 'a' } },
      { a: { bootstrap: false, pairsWith: 'b' }, b: { bootstrap: false, pairsWith: 'a' } },
      { a: { bootstrap: true, pairsWith: 'c' }, b: { bootstrap: false, pairsWith: 'a' } },
      { a: { bootstrap: 'true', pairsWith: 'b' }, b: { bootstrap: false, pairsWith: 'a' } },
      { A: { bootstrap: true, pairsWith: 'b' }, b: { bootstrap: false, pairsWith: 'A' } },
      { a: { bootstrap: true, pairsWith: 'b' }, b: { bootstrap: false, pairsWith: 'a' }, c: { bootstrap: false, pairsWith: 'a' } },
    ]) {
      expect(() => derive(broken)).toThrow('shardApps');
    }
  });
  it('sends only console logs to a capped Log Analytics workspace that stays inside the free allowance', () => {
    expect(assertLogAnalytics(deployTarget.logAnalytics)).toEqual({
      retentionInDays: 30, dailyQuotaGb: 0.1, categories: ['ContainerAppConsoleLogs'],
    });
    const valid = deployTarget.logAnalytics;
    for (const broken of [undefined, {}, { ...valid, retentionInDays: 90 }, { ...valid, retentionInDays: 29 },
      { ...valid, dailyQuotaGb: 0 }, { ...valid, dailyQuotaGb: 0.2 }, { ...valid, dailyQuotaGb: '0.1' },
      { ...valid, categories: [] }, { ...valid, categories: ['AllLogs'] }, { ...valid, categories: ['AppServiceConsoleLogs'] },
      { ...valid, categories: ['ContainerAppConsoleLogs', 'ContainerAppConsoleLogs'] }, { ...valid, sku: 'Free' }]) {
      expect(() => assertLogAnalytics(broken)).toThrow('logAnalytics');
    }
    const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
    for (const fragment of ["param logAnalytics object = loadJsonContent('deploy.json').logAnalytics",
      "resource logWorkspace 'Microsoft.OperationalInsights/workspaces@2023-09-01'", 'retentionInDays: logAnalytics.retentionInDays',
      'dailyQuotaGb: logAnalytics.dailyQuotaGb', "resource environmentDiagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview'",
      'scope: environments[index]', 'workspaceId: logWorkspace.id', "destination: 'azure-monitor'",
      'logs: map(logAnalytics.categories, category => { category: category, enabled: true })']) {
      expect(bicep).toContain(fragment);
    }
  });

  it('sizes every shard container app from infra/deploy.json and scales it between zero and one replica', () => {
    expect(assertShardContainer(deployTarget.shardContainer)).toEqual({ cpu: 0.25, memory: '0.5Gi', cooldownSeconds: 120 });
    const valid = deployTarget.shardContainer;
    for (const broken of [undefined, {}, { ...valid, cpu: 0.3 }, { ...valid, cpu: 0 }, { ...valid, cpu: 4, memory: '8Gi' },
      { ...valid, memory: '2Gi' }, { ...valid, memory: 1 }, { ...valid, cpu: '0.5' }, { ...valid, cooldownSeconds: 30 },
      { ...valid, cooldownSeconds: 7200 }, { ...valid, cooldownSeconds: 300.5 }, { ...valid, minReplicas: 1 }]) {
      expect(() => assertShardContainer(broken)).toThrow('shardContainer');
    }
    expect(assertShardContainer({ cpu: 1.75, memory: '3.5Gi', cooldownSeconds: 60 })).toBeTruthy();
    const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
    for (const fragment of ["param shardContainer object = loadJsonContent('deploy.json').shardContainer",
      'cpu: shardContainer.cpu', 'memory: shardContainer.memory', 'cooldownPeriod: shardContainer.cooldownSeconds',
      'minReplicas: 0', 'maxReplicas: 1', "activeRevisionsMode: 'Single'", 'targetPort: containerPort', 'var containerPort = 8080',
      "{ name: 'TRUST_PROXY', value: 'azure' }"]) {
      expect(bicep).toContain(fragment);
    }
    expect(bicep).not.toContain('Microsoft.Web/serverfarms');
    expect(bicep).not.toContain('Microsoft.Web/sites');
    expect(readFileSync(new URL('../packages/server/Dockerfile', import.meta.url), 'utf8')).toMatch(/ENV[\s\S]*PORT=8080/);
  });

  it('pulls shard images from the shared registry through the shard identity', () => {
    expect(assertRegistry(deployTarget.registry)).toEqual({
      name: 'neonfallregistry', resourceGroup: 'neonfall-rg', repository: 'neonfall-server',
    });
    const valid = deployTarget.registry;
    for (const broken of [undefined, {}, { ...valid, name: 'ACR' }, { ...valid, name: 'acr-ld' }, { ...valid, resourceGroup: '' },
      { ...valid, repository: 'Neonfall' }, { ...valid, repository: 'neonfall/' }, { ...valid, server: 'neonfallregistry.azurecr.io' }]) {
      expect(() => assertRegistry(broken)).toThrow('registry');
    }
    const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
    for (const fragment of ["param registry object = loadJsonContent('deploy.json').registry",
      "scope: resourceGroup(registry.resourceGroup)", "var registryServer = '${registry.name}.azurecr.io'",
      'identity: shardIdentity.id', "{ name: 'AZURE_CLIENT_ID', value: shardIdentity.properties.clientId }"]) {
      expect(bicep).toContain(fragment);
    }
    expect(readFileSync(new URL('../infra/registryAccess.bicep', import.meta.url), 'utf8'))
      .toContain('7f951dda-4ed3-4680-a7ca-43fe172d538d');
  });

  it('hosts each tournament slot on a deployed shard with a setting the server accepts', () => {
    expect(deployTarget.shardLocations).toEqual({ 0: 'canadacentral' });
    const setting = tournamentSlotsSetting(deployTarget.tournamentSlots, deployTarget.shardLocations);
    expect(setting).toBe('jst=0,jst22=0,utc=0,utc22=0,est=0,est22=0');
    expect(tournamentHostsFrom(setting)).toEqual({ est22: 0, jst: 0, jst22: 0, utc: 0, utc22: 0, est: 0 });
    // Bicep's items() sorts keys, so the server must accept any order.
    expect(tournamentHostsFrom('est=0,est22=0,jst=2,jst22=2,utc=1,utc22=1'))
      .toEqual({ est22: 0, jst: 2, jst22: 2, utc: 1, utc22: 1, est: 0 });
    const shards = { 0: 'canadacentral', 1: 'westeurope' };
    for (const broken of [
      undefined,
      {},
      { jst: 0, utc: 1 },
      { jst: 0, jst22: 0, utc: 1, utc22: 1, est: 2, est22: 2 },
      { jst: 0, jst22: 0, utc: 1, utc22: 1, est: 0, est22: '0' },
      { jst: 0, jst22: 0, utc: 1, utc22: 1, est: 0, est22: 0, pst: 0 },
      { jst: 0, jst22: 0, utc: 1, utc22: 1, est: 0, cet: 0 },
    ]) {
      expect(() => tournamentSlotsSetting(broken, shards)).toThrow('tournamentSlots');
    }
    const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
    for (const fragment of ["param tournamentSlots object = loadJsonContent('deploy.json').tournamentSlots",
      "join(map(items(tournamentSlots), slot => '${slot.key}=${slot.value}'), ',')",
      "{ name: 'NEONFALL_TOURNAMENT_SLOTS', value: tournamentSlotSetting }"]) {
      expect(bicep).toContain(fragment);
    }
  });

  it('blocks a deploy while the shard hosts a running tournament or one within twenty minutes', () => {
    const startsAt = Date.UTC(2030, 0, 1, 23);
    const summary = (status, overrides = {}) => ({ id: 'est-2030-01-01', status, startsAt, hostShard: 0, ...overrides });
    const catalog = (...tournaments) => ({ serverNow: startsAt, tournaments });
    const minutes = (count) => count * 60_000;
    expect(tournamentDeployBlock(catalog(summary('running')), 0, startsAt + minutes(90))).toContain('is running on shard 0');
    expect(tournamentDeployBlock(catalog(summary('running')), 1, startsAt)).toBeNull();
    expect(tournamentDeployBlock(catalog(summary('registration')), 0, startsAt - minutes(21))).toBeNull();
    expect(tournamentDeployBlock(catalog(summary('registration')), 0, startsAt - minutes(20))).toContain('starts at');
    expect(tournamentDeployBlock(catalog(summary('scheduled')), 0, startsAt - minutes(1))).toContain('starts at');
    // Past its start without running: the coordinator never picked it up; do not block forever.
    expect(tournamentDeployBlock(catalog(summary('registration')), 0, startsAt + minutes(5))).toBeNull();
    for (const status of ['finished', 'cancelled']) {
      expect(tournamentDeployBlock(catalog(summary(status)), 0, startsAt)).toBeNull();
    }
    expect(tournamentDeployBlock(catalog(summary('finished'), summary('running', { id: 'utc-2030-01-01', hostShard: 0 })), 0, startsAt))
      .toContain('utc-2030-01-01');
    expect(tournamentDeployBlock({}, 0, startsAt)).toBeNull();
  });

  it('blocks a deploy that moves a live tournament to another shard, such as off a removed one', () => {
    const startsAt = Date.UTC(2030, 0, 1, 9);
    const jst = (status, hostShard = 2) => ({ serverNow: startsAt, tournaments: [
      { id: 'jst-2030-01-01', slot: 'jst', status, startsAt, hostShard }] });
    const nextHosts = { jst: 0, jst22: 0, utc: 0, utc22: 0, est: 0, est22: 0 };
    // Shard 0's catalog lists shard 2's tournament; without the new hosts it is not shard 0's concern.
    expect(tournamentDeployBlock(jst('running'), 0, startsAt)).toBeNull();
    expect(tournamentDeployBlock(jst('running'), 0, startsAt, { nextHosts }))
      .toBe('Tournament jst-2030-01-01 is running on shard 2, which this deploy moves to shard 0. Deploy after it finishes.');
    expect(tournamentDeployBlock(jst('registration'), 0, startsAt - 60_000, { nextHosts })).toContain('moves to shard 0');
    expect(tournamentDeployBlock(jst('registration'), 0, startsAt - 21 * 60_000, { nextHosts })).toBeNull();
    for (const status of ['finished', 'cancelled']) {
      expect(tournamentDeployBlock(jst(status), 0, startsAt, { nextHosts })).toBeNull();
    }
    // A host that stays put still blocks only through its own shard's catalog.
    expect(tournamentDeployBlock(jst('running', 0), 1, startsAt, { nextHosts })).toBeNull();
    expect(tournamentDeployBlock(jst('running', 0), 0, startsAt, { nextHosts })).toContain('is running on shard 0.');
  });

  it('skips only unreadable running apps during explicit cold recovery', () => {
    expect(shouldReadTournamentCatalog({ state: 'Running', health: {} }, false)).toBe(true);
    expect(shouldReadTournamentCatalog({ state: 'Running', health: {} }, true)).toBe(true);
    expect(shouldReadTournamentCatalog({ state: 'Running', health: null }, false)).toBe(true);
    expect(shouldReadTournamentCatalog({ state: 'Running', health: null }, true)).toBe(false);
    expect(shouldReadTournamentCatalog({ state: 'Stopped', health: null }, true)).toBe(false);
  });

  it('derives both apps of every shard exactly as infra/main.bicep declares them', () => {
    expect(s1.a).toEqual({
      shard: 1, instance: 'a', appName: 'neonfall-s1-a', url: 'https://s1-a.neonfall.example.com',
      partition: 's1', namespace: ROOM_CODE_ALPHABET, region: 'westeurope',
    });
    expect(s1.b).toMatchObject({ instance: 'b', appName: 'neonfall-s1-b', url: 'https://s1-b.neonfall.example.com', partition: 's1' });
    expect(ROOM_CODE_ALPHABET).toBe(CORE_ALPHABET);
    const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
    for (const fragment of ["param shardAppRoles object = loadJsonContent('deploy.json').shardApps",
      "appName: '${name}-s${shardIds[shardIndex]}-${role.key}'", "dnsRecord: 's${shardIds[shardIndex]}-${role.key}.${dnsLabel}'",
      "url: 'https://s${shardIds[shardIndex]}-${role.value.pairsWith}.${siteHost}'",
      "partition: 's${shardIds[shardIndex]}'", `var roomNamespace = '${ROOM_CODE_ALPHABET}'`,
      "value: app.bootstrap ? 'true' : 'false'"]) {
      expect(bicep).toContain(fragment);
    }
    // ARM's string(bool) writes "True", which handoverEnvironmentFrom rejects at startup.
    expect(bicep).not.toMatch(/value: string\([^)]*(==|bootstrap)/);
  });

  it('gives both apps settings the server accepts, each allowlisting only its sibling', () => {
    for (const { a, b } of pairs) {
      for (const [self, peer] of [[a, b], [b, a]]) {
        const parsed = handoverEnvironmentFrom({
          SHARD_ID: String(self.shard), NEONFALL_INSTANCE: self.instance, NEONFALL_PARTITION: self.partition,
          NEONFALL_ROOM_NAMESPACE: self.namespace, NEONFALL_HANDOVER_BOOTSTRAP_ACTIVE: String(self.instance === 'a'),
          NEONFALL_HANDOVER_PEERS: JSON.stringify([{ shard: peer.shard, instance: peer.instance, partition: peer.partition, url: peer.url }]),
        }, 'new-sha');
        expect(parsed.endpoint).toMatchObject({ shard: self.shard, instance: self.instance, partition: self.partition });
        expect(parsed.bootstrapActive).toBe(self.instance === 'a');
        expect(parsed.peers).toEqual([{ shard: peer.shard, instance: peer.instance, partition: peer.partition, url: peer.url }]);
      }
    }
  });

  it('requires the deployed outputs to match the derived pairs', () => {
    const deployed = pairs.flatMap(({ a, b }) => [b, a]);
    expect(() => assertShardInstances(pairs, deployed)).not.toThrow();
    expect(() => assertShardInstances(pairs, deployed.slice(1))).toThrow('do not match');
    expect(() => assertShardInstances(pairs, [{ ...deployed[0], url: 'https://other.example' }, ...deployed.slice(1)])).toThrow('do not match');
    expect(() => assertShardInstances(pairs, undefined)).toThrow('do not match');
  });
});

describe('rollout planning', () => {
  it('classifies apps from their running status and positive health only', () => {
    expect(appRole(undefined, s1.a)).toBe('missing');
    expect(appRole({ state: 'missing', health: null }, s1.a)).toBe('missing');
    expect(appRole({ state: 'Stopped', health: null }, s1.a)).toBe('stopped');
    expect(appRole({ state: 'Progressing', health: health(s1.a) }, s1.a)).toBe('unknown');
    expect(appRole(running(health(s1.a)), s1.a)).toBe('active');
    expect(appRole(running(health(s1.a, { state: 'standby', accepting: false })), s1.a)).toBe('idle');
    expect(appRole(running(health(s1.a, { state: 'drained', accepting: false })), s1.a)).toBe('idle');
    expect(appRole(running(health(s1.a, { state: 'warming', accepting: false })), s1.a)).toBe('unknown');
    expect(appRole(running({ ok: true, shard: 1, version: 'old' }), s1.a)).toBe('legacy');
    expect(appRole(running(null), s1.a)).toBe('unknown');
    expect(appRole(running(health(s1.b)), s1.a)).toBe('unknown');
  });

  it('hands over from whichever app is the active owner', () => {
    const forward = planShardRollout(s1, apps([['neonfall-s1-a', running(health(s1.a))], ['neonfall-s1-b', { state: 'Stopped' }]]));
    expect(forward).toMatchObject({ mode: 'handover', source: s1.a, target: s1.b });
    const back = planShardRollout(s1, apps([['neonfall-s1-a', { state: 'Stopped' }], ['neonfall-s1-b', running(health(s1.b))]]));
    expect(back).toMatchObject({ mode: 'handover', source: s1.b, target: s1.a });
    const idleTarget = planShardRollout(s1, apps([
      ['neonfall-s1-a', running(health(s1.a))], ['neonfall-s1-b', running(health(s1.b, { state: 'drained', accepting: false }))],
    ]));
    expect(idleTarget).toMatchObject({ mode: 'handover', source: s1.a, target: s1.b });
  });

  it('deploys A cold on the first switch or when nothing owns the shard', () => {
    const first = planShardRollout(s0, apps([['neonfall-s0-a', running({ ok: true, shard: 0, version: 'old' })]]));
    expect(first).toMatchObject({ mode: 'cold', target: s0.a, other: s0.b });
    const none = planShardRollout(s0, apps([['neonfall-s0-a', { state: 'Stopped' }], ['neonfall-s0-b', { state: 'Stopped' }]]));
    expect(none).toMatchObject({ mode: 'cold', target: s0.a });
  });

  it('refuses to guess about an unreadable running app or two owners, unless --cold', () => {
    const unreadable = apps([['neonfall-s1-a', running(null)], ['neonfall-s1-b', { state: 'Stopped' }]]);
    expect(() => planShardRollout(s1, unreadable)).toThrow('--cold');
    const both = apps([['neonfall-s1-a', running(health(s1.a))], ['neonfall-s1-b', running(health(s1.b))]]);
    expect(() => planShardRollout(s1, both)).toThrow('two active owners');
    expect(planShardRollout(s1, both, { cold: true })).toMatchObject({ mode: 'cold', target: s1.a, other: s1.b });
  });
});

describe('account settings and browser map', () => {
  it('gives every app its own auth origin and only the sign-in shard the Google client, sharing the site callback', () => {
    const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
    for (const fragment of ['@secure()\nparam accountSettings object'.replace('\n', bicep.includes('\r\n') ? '\r\n' : '\n'),
      "{ name: 'AUTH_SERVER_URL', value: 'https://${app.host}' }",
      "{ name: 'AUTH_SESSION_SECRET', secretRef: 'auth-session-secret' }",
      '], app.shard == authShard ? [',
      "{ name: 'GOOGLE_CLIENT_SECRET', secretRef: 'google-client-secret' }",
      "{ name: 'GOOGLE_REDIRECT_URI', value: accountSettings.GOOGLE_REDIRECT_URI }"]) {
      expect(bicep).toContain(fragment);
    }
    // Secrets reach the container only through secretRef, never as plain values, and never through outputs.
    expect(bicep).not.toMatch(/name: '(AUTH_SESSION_SECRET|GOOGLE_CLIENT_SECRET)', value:/);
    expect(bicep).toContain("{ name: 'auth-session-secret', value: accountSettings.AUTH_SESSION_SECRET }");
    expect(bicep.slice(bicep.indexOf('output '))).not.toContain('accountSettings');
  });

  it('points each shard at its active app while listing both apps and every origin', () => {
    const map = shardMap(pairs, new Map([[0, s0.a], [1, s1.b]]));
    expect(map.shards.map(({ id, url }) => [id, url])).toEqual([[0, s0.a.url], [1, s1.b.url]]);
    expect(map.shards.map(({ id, region }) => [id, region])).toEqual([[0, 'canadacentral'], [1, 'westeurope']]);
    expect(map.shards.every(({ sleeps }) => sleeps === true)).toBe(true);
    expect(map.shards[1].instances).toEqual([
      { instance: 'a', url: s1.a.url, partition: 's1', namespace: ROOM_CODE_ALPHABET },
      { instance: 'b', url: s1.b.url, partition: 's1', namespace: ROOM_CODE_ALPHABET },
    ]);
    expect(map.origins).toEqual([s0.a.url, s0.b.url, s1.a.url, s1.b.url]);
    expect(() => shardMap(pairs, new Map([[0, s0.a]]))).toThrow('no resolved active app');
  });

  it('checks the published map and both HTTP and WebSocket CSP origins', async () => {
    const map = shardMap(pairs, new Map([[0, s0.a], [1, s1.b]]));
    const connect = map.origins.flatMap((origin) => [origin, origin.replace(/^https:/, 'wss:')]);
    let published = { shards: map.shards };
    let policy = `default-src 'self'; connect-src 'self' ${connect.join(' ')};`;
    const fetcher = vi.fn(async (url) => String(url).endsWith('/shards.json')
      ? response(200, published)
      : { ...response(200), headers: new Headers({ 'content-security-policy': policy }) });
    await expect(verifyPublishedShardMap('https://game.example.test', map, { fetcher })).resolves.toBe(true);
    policy = `connect-src 'self' ${connect.slice(0, -1).join(' ')};`;
    await expect(verifyPublishedShardMap('https://game.example.test', map, { fetcher })).rejects.toThrow('published CSP');
    published = { shards: [{ ...map.shards[0] }, { ...map.shards[1], url: s1.a.url }] };
    await expect(verifyPublishedShardMap('https://game.example.test', map, { fetcher })).rejects.toThrow('new active apps');
    published = { shards: [{ ...map.shards[0] }, { ...map.shards[1], region: 'canadacentral' }] };
    await expect(verifyPublishedShardMap('https://game.example.test', map, { fetcher })).rejects.toThrow('new active apps');
    published = { shards: [{ ...map.shards[0] }, { ...map.shards[1], sleeps: undefined }] };
    await expect(verifyPublishedShardMap('https://game.example.test', map, { fetcher })).rejects.toThrow('new active apps');
  });
});

describe('handover request authentication', () => {
  const request = {
    method: 'POST', path: '/internal/handover/begin', issuedAt: 1_800_000_000_000,
    nonce: '0123456789abcdef0123456789abcdef', body: { handoffId: 'handoff-1', source: { generation: 'a1' } },
  };

  it('matches the server signer over exact body bytes with the decoded session-key HKDF', () => {
    const signed = signHandoverRequest(secret, request);
    expect(signed.body).toBe(JSON.stringify(request.body));
    expect(signed.headers['x-neonfall-handover-time']).toBe(String(request.issuedAt));
    const serverKey = Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64url'), Buffer.alloc(0), 'neonfall-handover-v1', 32));
    expect(signed.headers['x-neonfall-handover-signature']).toBe(serverSignHandoverRequest(
      serverKey, 'POST', request.path, request.issuedAt, request.nonce, signed.body,
    ));
    expect(verifyHandoverSignature(secret, request, signed.headers['x-neonfall-handover-signature'])).toBe(true);
    expect(verifyHandoverSignature(secret, { ...request, path: '/other' }, signed.headers['x-neonfall-handover-signature'])).toBe(false);
    expect(() => signHandoverRequest('short', request)).toThrow('AUTH_SESSION_SECRET');
  });
});

describe('handover health gates', () => {
  it('requires a ready source and a held target on the expected build', () => {
    expect(assertHandoverSourceHealth(health(s1.a), s1.a)).toBe('a-gen');
    expect(() => assertHandoverSourceHealth({ ok: true, shard: 1, accepting: true }, s1.a)).toThrow('refusing the handover');
    const standby = health(s1.b, { state: 'standby', accepting: false });
    expect(assertHandoverTargetStandby(standby, s1.b, null, 'new-sha')).toBe('b-gen');
    expect(() => assertHandoverTargetStandby(standby, s1.b, 'other', 'new-sha')).toThrow('held build');
    expect(() => assertHandoverTargetStandby(standby, s1.b, null, 'old-sha')).toThrow('held build');
    expect(() => assertHandoverTargetStandby({ ...standby, accepting: true }, s1.b, null, 'new-sha')).toThrow('held build');
  });

  it('accepts only a drained source receipt paired with its ready successor', () => {
    const proof = evidence(s1.a, s1.b, 'id-1', 'a-1', 'b-2');
    const match = { source: s1.a, target: s1.b, sourceGeneration: 'a-1', targetGeneration: 'b-2', handoffId: 'id-1', expectedVersion: 'new-sha' };
    expect(handoverHealthComplete(proof.sourceHealth, proof.targetHealth, match)).toBe(true);
    expect(handoverHealthComplete({ ...proof.sourceHealth, state: 'saved' }, proof.targetHealth, match)).toBe(false);
    expect(handoverHealthComplete(proof.sourceHealth, { ...proof.targetHealth, version: 'old-sha' }, match)).toBe(false);
    expect(handoverHealthComplete(proof.sourceHealth, { ...proof.targetHealth, handoffId: 'stale' }, match)).toBe(false);
  });

  it('requires the new owner to serve this build and support the client protocol', () => {
    expect(assertActiveFleetHealth(health(s1.b), s1.b, 18, 'new-sha')).toBe(true);
    expect(() => assertActiveFleetHealth(health(s1.b, { minProtocolVersion: 19 }), s1.b, 18)).toThrow('client protocol');
    expect(() => assertActiveFleetHealth(health(s1.b, { version: 'old' }), s1.b, 18, 'new-sha')).toThrow('must serve new-sha');
  });
});

describe('bounded peer handover', () => {
  const source = s1.a;
  const target = s1.b;

  it('waits for the target lease only while the source is ready and the target stays standby', async () => {
    const proof = evidence(source, target, 'reuse', 'a-1', 'b-2');
    let current = 1000;
    let nonceIndex = 0;
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response(409, { status: 'fenced' }))
      .mockResolvedValueOnce(response(200, health(source, { generation: 'a-1' })))
      .mockResolvedValueOnce(response(200, health(target, { generation: 'b-2', state: 'standby', accepting: false, ready: false })))
      .mockResolvedValueOnce(response(202, { status: 'accepted' }))
      .mockResolvedValueOnce(response(200, proof.sourceHealth))
      .mockResolvedValueOnce(response(200, proof.targetHealth));
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha', secret,
      id: 'reuse', fetcher, now: () => current, nonce: () => `fresh-proof-nonce-${nonceIndex++}`,
      wait: async (milliseconds) => { current += milliseconds; },
    })).resolves.toMatchObject({ handoffId: 'reuse' });
    expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[3][1].body);
    expect(fetcher.mock.calls[0][1].headers['x-neonfall-handover-nonce']).not.toBe(fetcher.mock.calls[3][1].headers['x-neonfall-handover-nonce']);

    const changed = vi.fn()
      .mockResolvedValueOnce(response(409))
      .mockResolvedValueOnce(response(200, proof.sourceHealth))
      .mockResolvedValueOnce(response(200, proof.targetHealth));
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha', secret,
      id: 'changed', fetcher: changed,
    })).rejects.toThrow('refusing the handover');
  });

  it('resends the same begin after a transport failure, and gives up at the deadline', async () => {
    const proof = evidence(source, target, 'flaky', 'a-1', 'b-2');
    let current = 0;
    let nonceIndex = 0;
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(response(202, { status: 'accepted' }))
      .mockResolvedValueOnce(response(200, proof.sourceHealth))
      .mockResolvedValueOnce(response(200, proof.targetHealth));
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha', secret,
      id: 'flaky', fetcher, now: () => current, nonce: () => `transport-retry-nonce-${nonceIndex++}`,
      wait: async (milliseconds) => { current += milliseconds; },
    })).resolves.toMatchObject({ handoffId: 'flaky' });
    expect(fetcher.mock.calls[1][1].body).toBe(fetcher.mock.calls[0][1].body);

    current = 0;
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha', secret,
      id: 'down', now: () => current, timeoutMs: 5, intervalMs: 2, fetcher: vi.fn().mockRejectedValue(new TypeError('fetch failed')),
      wait: async (milliseconds) => { current += milliseconds; },
    })).rejects.toThrow('was not reachable before timeout (fetch failed)');
  });

  it('sends one signed begin request and waits for both exact terminal health receipts', async () => {
    const proof = evidence(source, target, 'handoff-1', 'a-1', 'b-2');
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response(202, { status: 'accepted' }))
      .mockResolvedValueOnce(response(200, proof.sourceHealth))
      .mockResolvedValueOnce(response(200, proof.targetHealth));
    const result = await beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha',
      secret, id: 'handoff-1', fetcher, now: () => 1_800_000_000_000, nonce: () => '0123456789abcdef0123456789abcdef',
    });
    expect(result).toMatchObject({ handoffId: 'handoff-1', sourceGeneration: 'a-1', targetGeneration: 'b-2' });
    expect(fetcher.mock.calls[0][0]).toBe(`${target.url}/internal/handover/begin`);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({
      handoffId: 'handoff-1', source: { instance: 'a', generation: 'a-1' }, target: { instance: 'b', generation: 'b-2' },
    });
  });

  it('replays release when the exact restored target is waiting on a frozen source', async () => {
    const proof = evidence(source, target, 'handoff-1', 'a-1', 'b-2');
    const pendingSource = {
      ...proof.sourceHealth, state: 'handoff',
    };
    const pendingTarget = {
      ...proof.targetHealth, accepting: false,
    };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response(202, { status: 'accepted' }))
      .mockResolvedValueOnce(response(200, pendingSource))
      .mockResolvedValueOnce(response(200, pendingTarget))
      .mockResolvedValueOnce(response(202, { status: 'accepted' }))
      .mockResolvedValueOnce(response(200, proof.sourceHealth))
      .mockResolvedValueOnce(response(200, proof.targetHealth));
    let current = 1_800_000_000_000;
    let nonceIndex = 0;
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha',
      secret, id: 'handoff-1', fetcher, now: () => current,
      nonce: () => `release-retry-nonce-${nonceIndex++}`,
      wait: async (milliseconds) => { current += milliseconds; },
    })).resolves.toMatchObject({ handoffId: 'handoff-1' });
    expect(fetcher.mock.calls[3][0]).toBe(`${source.url}/internal/handover/release`);
    expect(fetcher.mock.calls[3][1]).toMatchObject({ method: 'POST' });
    expect(fetcher.mock.calls[3][1].body).toBe(fetcher.mock.calls[0][1].body);
    expect(fetcher.mock.calls[3][1].headers['x-neonfall-handover-nonce'])
      .not.toBe(fetcher.mock.calls[0][1].headers['x-neonfall-handover-nonce']);
  });

  it('does not replay release for mismatched handoff evidence', async () => {
    const proof = evidence(source, target, 'handoff-1', 'a-1', 'b-2');
    const fetcher = vi.fn(async (url) => {
      if (url === `${target.url}/internal/handover/begin`) return response(202, { status: 'accepted' });
      if (url === `${source.url}/health`) return response(200, { ...proof.sourceHealth, state: 'handoff' });
      if (url === `${target.url}/health`) return response(200, { ...proof.targetHealth, accepting: false, handoffId: 'other' });
      throw new Error(`Unexpected request ${url}`);
    });
    let current = 0;
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha',
      secret, id: 'handoff-1', fetcher, now: () => current, timeoutMs: 1, intervalMs: 1,
      wait: async (milliseconds) => { current += milliseconds; },
    })).rejects.toThrow('did not reach matching drained/ready health');
    expect(fetcher.mock.calls.some(([url]) => url === `${source.url}/internal/handover/release`)).toBe(false);
  });

  it('does not treat 404, a wrong receipt or a timeout as drained evidence', async () => {
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha', secret,
      id: 'missing', fetcher: vi.fn(async () => response(404)),
    })).rejects.toThrow('must return HTTP 202');
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha', secret,
      id: 'bad-receipt', fetcher: vi.fn(async () => response(202, { status: 'ready' })),
    })).rejects.toThrow('did not return the accepted status');
    let current = 0;
    await expect(beginAndWaitForHandover({
      source, target, sourceGeneration: 'a-1', targetGeneration: 'b-2', expectedVersion: 'new-sha', secret,
      id: 'bounded', now: () => current, timeoutMs: 5, intervalMs: 2,
      fetcher: vi.fn().mockResolvedValueOnce(response(202, { status: 'accepted' })).mockResolvedValue(response(404)),
      wait: async (milliseconds) => { current += milliseconds; },
    })).rejects.toThrow('did not reach matching drained/ready health');
  });
});
