import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDeployTarget, requireSiteHost } from './deployTarget.mjs';

const committed = JSON.parse(readFileSync(new URL('../infra/deploy.json', import.meta.url), 'utf8'));
const GUID = '01234567-89ab-cdef-0123-456789abcdef';

describe('deployment target with private overrides', () => {
  let root;
  const workspace = (local) => {
    root = mkdtempSync(join(tmpdir(), 'neonfall-target-'));
    mkdirSync(join(root, 'infra'));
    writeFileSync(join(root, 'infra/deploy.json'), JSON.stringify(committed));
    if (local !== undefined) writeFileSync(join(root, 'infra/deploy.local.json'), typeof local === 'string' ? local : JSON.stringify(local));
    return root;
  };
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = undefined; });

  it('commits only placeholders that can never be deployed', () => {
    expect(committed.siteHost).toBe('neonfall.example.com');
    expect(() => requireSiteHost(committed)).toThrow('deploy.local.json');
    expect(committed).not.toHaveProperty('subscription');
    expect(committed).not.toHaveProperty('operatorPrincipal');
    expect(readFileSync(new URL('../.gitignore', import.meta.url), 'utf8')).toMatch(/^infra\/deploy\.local\.json$/m);
  });

  it('keeps the committed defaults without a private file', () => {
    expect(readDeployTarget(workspace(), '')).toEqual(committed);
  });

  it('replaces whole top-level keys from the private file, including private-only keys', () => {
    const registry = { name: 'privateregistry', resourceGroup: 'shared-rg', repository: 'neonfall-server' };
    const target = readDeployTarget(workspace({
      siteHost: 'play.contoso.com', registry, subscription: GUID, operatorPrincipal: GUID,
    }), '');
    expect(target).toMatchObject({ siteHost: 'play.contoso.com', registry, subscription: GUID, name: committed.name });
    expect(requireSiteHost(target)).toBe('play.contoso.com');
  });

  it.each([
    ['unknown keys', { sitehost: 'play.contoso.com' }, 'unknown key'],
    ['malformed subscriptions', { subscription: 'my-subscription' }, 'GUID'],
    ['uppercase GUIDs', { operatorPrincipal: GUID.toUpperCase() }, 'GUID'],
    ['non-object files', '[]', 'JSON object'],
    ['invalid JSON', '{', 'not valid JSON'],
  ])('rejects %s', (_, local, message) => {
    expect(() => readDeployTarget(workspace(local), '')).toThrow(message);
  });

  it('refuses private keys in the committed file and a named private file that is missing', () => {
    workspace();
    expect(() => readDeployTarget(root, 'missing.json')).toThrow('does not exist');
    writeFileSync(join(root, 'infra/deploy.json'), JSON.stringify({ ...committed, subscription: GUID }));
    expect(() => readDeployTarget(root, '')).toThrow('must not set "subscription"');
  });

  it.each(['contoso.com', 'Neonfall.contoso.com', 'neonfall.contoso.com.', 'neonfall..contoso.com', 'play.example.org', 'play.site.test'])(
    'refuses site host %s', (siteHost) => {
      expect(() => requireSiteHost({ siteHost })).toThrow();
    });

  it('feeds every target setting to the template, deriving the DNS label and zone from siteHost', () => {
    const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
    for (const fragment of ["param siteHost string = loadJsonContent('deploy.json').siteHost",
      "var dnsLabel = split(siteHost, '.')[0]", 'var dnsZoneName = substring(siteHost, length(dnsLabel) + 1)']) {
      expect(bicep).toContain(fragment);
    }
    expect(bicep).not.toMatch(/param dnsZoneName|param dnsLabel/);
    const deploy = readFileSync(new URL('./deploy.mjs', import.meta.url), 'utf8');
    for (const parameter of ['siteHost', 'shardAppRoles: { value: target.shardApps }', 'shardContainer: { value: target.shardContainer }',
      'registry: { value: target.registry }', 'logAnalytics: { value: target.logAnalytics }', 'tournamentSlots: { value: target.tournamentSlots }']) {
      expect(deploy).toContain(parameter);
    }
    expect(deploy).toContain('deployTarget: fingerprint(target)');
  });
});
