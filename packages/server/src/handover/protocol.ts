import { createHmac, timingSafeEqual } from 'node:crypto';

export interface HandoverPeer {
  shard: number;
  instance: string;
  partition: string;
  generation?: string;
  url: string;
}

export interface HandoverEndpoint extends HandoverPeer {
  generation: string;
}

export interface HandoverJob {
  handoffId: string;
  source: HandoverEndpoint;
  target: HandoverEndpoint;
}

export interface HandoverProof {
  issuedAt: number;
  nonce: string;
  signature: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INSTANCE_PARTITION_ID = /^[a-z0-9-]{1,32}$/;
const NONCE = /^[A-Za-z0-9_-]{16,96}$/;
const MAX_URL_LENGTH = 512;
export const HANDOVER_PROOF_WINDOW_MS = 60_000;

export function isHandoverEndpoint(value: unknown): value is HandoverEndpoint {
  return isHandoverPeer(value) && typeof value.generation === 'string' && ID.test(value.generation);
}

export function isHandoverPeer(value: unknown): value is HandoverPeer {
  if (!isRecord(value) || !hasKeys(value, ['shard', 'instance', 'partition', 'url'], ['generation']) ||
      typeof value.shard !== 'number' || !Number.isInteger(value.shard) || value.shard < 0 || value.shard > 31 ||
      typeof value.instance !== 'string' || !INSTANCE_PARTITION_ID.test(value.instance) ||
      typeof value.partition !== 'string' || !INSTANCE_PARTITION_ID.test(value.partition) ||
      (value.generation !== undefined && (typeof value.generation !== 'string' || !ID.test(value.generation))) ||
      typeof value.url !== 'string' || value.url.length > MAX_URL_LENGTH) return false;
  try {
    const url = new URL(value.url);
    return url.origin === value.url && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch {
    return false;
  }
}

export function isHandoverJob(value: unknown): value is HandoverJob {
  return isRecord(value) && hasExactKeys(value, ['handoffId', 'source', 'target']) &&
    typeof value.handoffId === 'string' && ID.test(value.handoffId) &&
    isHandoverEndpoint(value.source) && isHandoverEndpoint(value.target) &&
    value.source.shard === value.target.shard &&
    value.source.partition === value.target.partition &&
    value.source.generation !== value.target.generation;
}

export function isHandoverProof(value: unknown): value is HandoverProof {
  return isRecord(value) && typeof value.issuedAt === 'number' && Number.isSafeInteger(value.issuedAt) && value.issuedAt >= 0 &&
    typeof value.nonce === 'string' && NONCE.test(value.nonce) &&
    typeof value.signature === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.signature);
}

/** Canonical management signing bytes: METHOD, path, timestamp, nonce, and exact JSON body, newline-delimited. */
export function handoverSigningPayload(
  method: string,
  path: string,
  issuedAt: number,
  nonce: string,
  body: string,
): string {
  return `${method.toUpperCase()}\n${path}\n${issuedAt}\n${nonce}\n${body}`;
}

export function signHandoverRequest(
  key: Uint8Array,
  method: string,
  path: string,
  issuedAt: number,
  nonce: string,
  body: string,
): string {
  return createHmac('sha256', key)
    .update(handoverSigningPayload(method, path, issuedAt, nonce, body))
    .digest('base64url');
}

export function verifyHandoverRequest(
  key: Uint8Array,
  method: string,
  path: string,
  body: string,
  proof: HandoverProof,
  now: number,
): boolean {
  if (Math.abs(now - proof.issuedAt) > HANDOVER_PROOF_WINDOW_MS) return false;
  const expected = Buffer.from(signHandoverRequest(key, method, path, proof.issuedAt, proof.nonce, body));
  const actual = Buffer.from(proof.signature);
  return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function hasKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key));
}