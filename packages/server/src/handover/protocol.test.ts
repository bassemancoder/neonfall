import { describe, expect, it } from 'vitest';
import {
  handoverEnvironmentFrom, handoverKeyFromSecret,
} from './HandoverCoordinator';
import {
  isHandoverJob, isHandoverPeer, isHandoverProof, signHandoverRequest, verifyHandoverRequest,
  type HandoverJob,
} from './protocol';

const source = { shard: 0, instance: 'a', partition: 'main', generation: 'g-a', url: 'https://a.example' };
const target = { shard: 0, instance: 'c', partition: 'main', generation: 'g-c', url: 'https://c.example' };
const job: HandoverJob = { handoffId: 'move-1', source, target };

describe('handover request protocol', () => {
  it('validates exact cross-generation jobs and rejects unsafe endpoints', () => {
    expect(isHandoverJob(job)).toBe(true);
    expect(isHandoverJob({ ...job, target: { ...target, shard: 1 } })).toBe(false);
    expect(isHandoverJob({ ...job, target: { ...target, partition: 'other' } })).toBe(false);
    expect(isHandoverJob({ ...job, target: { ...target, url: 'http://remote.example' } })).toBe(false);
    expect(isHandoverJob({ ...job, target: { ...target, generation: source.generation } })).toBe(false);
    expect(isHandoverJob({ ...job, extra: 'unvalidated' })).toBe(false);
    expect(isHandoverPeer({ ...source, shard: '0' })).toBe(false);
    expect(isHandoverPeer({ ...source, instance: 'a'.repeat(33) })).toBe(false);
    expect(isHandoverPeer({ ...source, partition: 'p'.repeat(33) })).toBe(false);
  });

  it('signs the exact canonical method/path/time/nonce/body and rejects stale or altered requests', () => {
    const key = Buffer.alloc(32, 7);
    const body = JSON.stringify(job);
    const issuedAt = 50_000;
    const nonce = 'abcdefghijklmnopqr';
    const signature = signHandoverRequest(key, 'post', '/internal/handover/prepare', issuedAt, nonce, body);
    const proof = { issuedAt, nonce, signature };
    expect(isHandoverProof(proof)).toBe(true);
    expect(isHandoverProof({ ...proof, issuedAt: null })).toBe(false);
    expect(verifyHandoverRequest(key, 'POST', '/internal/handover/prepare', body, proof, issuedAt)).toBe(true);
    expect(verifyHandoverRequest(key, 'POST', '/internal/handover/release', body, proof, issuedAt)).toBe(false);
    expect(verifyHandoverRequest(key, 'POST', '/internal/handover/prepare', `${body} `, proof, issuedAt)).toBe(false);
    expect(verifyHandoverRequest(key, 'POST', '/internal/handover/prepare', body, proof, issuedAt + 60_001)).toBe(false);
  });

  it('keeps legacy startup unconfigured and rejects partial or unsafe topology configuration', () => {
    expect(handoverEnvironmentFrom({})).toBeNull();
    expect(() => handoverEnvironmentFrom({ NEONFALL_INSTANCE: 'a' })).toThrow('Incomplete handover topology');
    expect(() => handoverEnvironmentFrom({
      NEONFALL_INSTANCE: 'a', NEONFALL_GENERATION: 'g-a', NEONFALL_PARTITION: 'main',
      NEONFALL_ROOM_NAMESPACE: 'ABC', SHARD_ID: '0', NEONFALL_HANDOVER_PEERS: JSON.stringify([source]),
    })).toThrow('Invalid handover peer allowlist');
    expect(() => handoverEnvironmentFrom({
      NEONFALL_INSTANCE: 'a', NEONFALL_GENERATION: 'g-a', NEONFALL_PARTITION: 'main',
      NEONFALL_ROOM_NAMESPACE: 'ABC', SHARD_ID: '0', NEONFALL_HANDOVER_PEERS: JSON.stringify([target]),
      NEONFALL_HANDOVER_BOOTSTRAP_ACTIVE: 'true', NEONFALL_HANDOVER_STANDBY: 'true',
    })).toThrow('Invalid handover startup capability');
  });

  it('accepts stable peer allowlists without a target deployment generation', () => {
    const environment = handoverEnvironmentFrom({
      NEONFALL_INSTANCE: 'a', NEONFALL_GENERATION: 'g-a', NEONFALL_PARTITION: 'main',
      NEONFALL_ROOM_NAMESPACE: 'ABC', SHARD_ID: '0',
      NEONFALL_HANDOVER_PEERS: JSON.stringify([{ shard: 0, instance: 'b', partition: 'main', url: 'https://b.example' }]),
    });
    expect(environment?.peers).toEqual([
      { shard: 0, instance: 'b', partition: 'main', url: 'https://b.example' },
    ]);
  });

  it('derives a distinct per-boot generation from the build and parses the cold-reset nonce', () => {
    const settings = {
      NEONFALL_INSTANCE: 'a', NEONFALL_PARTITION: 'main', NEONFALL_ROOM_NAMESPACE: 'ABC', SHARD_ID: '0',
      NEONFALL_HANDOVER_PEERS: JSON.stringify([{ shard: 0, instance: 'b', partition: 'main', url: 'https://b.example' }]),
    };
    const first = handoverEnvironmentFrom(settings, 'abc1234')!;
    const second = handoverEnvironmentFrom(settings, 'abc1234')!;
    expect(first.endpoint.generation).toMatch(/^abc1234\.[0-9a-f]{8}$/);
    expect(first.endpoint.generation).not.toBe(second.endpoint.generation);
    expect(first.resetNonce).toBeUndefined();
    expect(handoverEnvironmentFrom({ ...settings, NEONFALL_HANDOVER_RESET: 'cold-1' }, 'abc1234')?.resetNonce).toBe('cold-1');
    expect(() => handoverEnvironmentFrom({ ...settings, NEONFALL_HANDOVER_RESET: 'bad nonce' })).toThrow('RESET');
  });

  it('derives a handover-only key from the 32-byte session secret', () => {
    const secret = Buffer.alloc(32, 9).toString('base64url');
    expect(handoverKeyFromSecret(secret)).toHaveLength(32);
    expect(handoverKeyFromSecret(secret)).not.toEqual(Buffer.from(secret, 'base64url'));
    expect(() => handoverKeyFromSecret('not-a-secret')).toThrow('AUTH_SESSION_SECRET');
  });
});