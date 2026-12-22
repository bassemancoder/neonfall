// The deployment target: the committed infra/deploy.json with the gitignored infra/deploy.local.json
// layered on top, one top-level key at a time (an object in the local file replaces the whole object).
// Values that identify one operator's Azure estate (site host, subscription, operator, shared
// registry and DNS groups) belong only in the local file; see infra/deploy.local.example.json.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const DEPLOY_FILE = 'infra/deploy.json';
export const DEPLOY_LOCAL_FILE = 'infra/deploy.local.json';
/** Keys only the private file may set, never infra/deploy.json. */
export const PRIVATE_KEYS = Object.freeze(['subscription', 'operatorPrincipal']);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A label under an existing zone that itself has at least two labels, like Bicep's <dnsLabel>.<dnsZoneName>.
const SITE_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}$/;
// RFC 2606 names: the committed defaults, which can never be deployed.
const PLACEHOLDER_HOST = /(?:^|\.)example\.(?:com|net|org)$|\.(?:example|invalid|test|localhost)$/;

function readJson(path, label) {
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object.`);
  return value;
}

/**
 * The merged target. NEONFALL_DEPLOY_LOCAL_FILE selects another private file, which must then exist;
 * without it a missing infra/deploy.local.json simply leaves the committed defaults.
 */
export function readDeployTarget(root = ROOT, localFile = process.env.NEONFALL_DEPLOY_LOCAL_FILE) {
  const base = readJson(resolve(root, DEPLOY_FILE), DEPLOY_FILE);
  for (const key of PRIVATE_KEYS) {
    if (key in base) throw new Error(`${DEPLOY_FILE} must not set "${key}"; put it in ${DEPLOY_LOCAL_FILE}.`);
  }
  const localPath = resolve(root, localFile || DEPLOY_LOCAL_FILE);
  if (!existsSync(localPath)) {
    if (localFile) throw new Error('NEONFALL_DEPLOY_LOCAL_FILE names a file that does not exist.');
    return base;
  }
  const overrides = readJson(localPath, 'The private deployment file');
  for (const key of Object.keys(overrides)) {
    if (!(key in base) && !PRIVATE_KEYS.includes(key)) throw new Error(`The private deployment file sets unknown key "${key}".`);
  }
  for (const key of PRIVATE_KEYS) {
    if (key in overrides && (typeof overrides[key] !== 'string' || !GUID.test(overrides[key]))) {
      throw new Error(`The private deployment file's "${key}" must be a lowercase GUID.`);
    }
  }
  return { ...base, ...overrides };
}

/** The deployed site host, refusing the committed placeholder so nothing is deployed to example.com. */
export function requireSiteHost(target) {
  const host = target?.siteHost;
  if (typeof host !== 'string' || !SITE_HOST.test(host)) {
    throw new Error('siteHost must be a lowercase host name such as neonfall.example.com: a label under an existing Azure DNS zone.');
  }
  if (PLACEHOLDER_HOST.test(host)) {
    throw new Error(`siteHost is still the placeholder ${host}. Set your own site host in ${DEPLOY_LOCAL_FILE}.`);
  }
  return host;
}
