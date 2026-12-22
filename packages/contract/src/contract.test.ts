import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generate } from '../scripts/generate.mjs';
import {
  validateClientMessage, validateHandoverManagementJob, validateHandoverManagementReply, validateHttpError,
} from './generated/validators';
import { operations } from './generated/operations';
import { strictValidator } from './testing';

const generated = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./generated/${name}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

describe('contract generation', () => {
  it('keeps the committed output in step with the spec', () => {
    for (const [name, content] of Object.entries(generate())) {
      if (content !== null) expect(generated(name), `${name} is stale; run npm run contract:generate`).toBe(content);
    }
  });

  it('emits validators that never compile code at runtime', () => {
    const code = generated('validators.js');
    expect(code).not.toMatch(/\bnew Function\b|\beval\(/);
    expect(code).not.toMatch(/\brequire\(/);
  });
});

describe('validator policy', () => {
  it('strips undeclared fields instead of rejecting them', () => {
    const value = { error: 'bad request', extra: 1 };
    expect(validateHttpError(value)).toBe(true);
    expect(value).toEqual({ error: 'bad request' });
  });

  it('rejects unknown enum values', () => {
    expect(validateClientMessage({ type: 'addBot', difficulty: 'hard', lobbyRevision: 1 })).toBe(true);
    expect(validateClientMessage({ type: 'addBot', difficulty: 'impossible', lobbyRevision: 1 })).toBe(false);
  });

  it('offers strict validators that report undeclared fields for tests', () => {
    expect(strictValidator('HttpError')({ error: 'x', extra: 1 })).toBe(false);
    expect(strictValidator('HttpError')({ error: 'x' })).toBe(true);
  });
});

describe('handover management contract', () => {
  it('declares the signed internal route and its action response codes', () => {
    expect(operations.getRoomResumeStatus.responses['400']).toBe('HttpError');
    expect(operations.postHandoverManagement).toEqual({
      method: 'POST',
      path: '/internal/handover/{action}',
      request: 'HandoverManagementJob',
      responses: {
        '200': 'HandoverManagementReply',
        '202': 'HandoverManagementReply',
        '400': 'HandoverManagementReply',
        '401': 'HandoverManagementReply',
        '404': 'HttpError',
        '409': 'HandoverManagementReply',
        '429': 'HandoverManagementReply',
        '503': 'HttpError',
      },
    });
  });

  it('requires endpoint generations and bounds shard IDs without modeling checkpoints', () => {
    const job = {
      handoffId: 'handoff-1',
      source: { shard: 0, instance: 'source', partition: 'east-1', generation: 'gen-1', url: 'https://source.example' },
      target: { shard: 0, instance: 'target', partition: 'east-1', generation: 'gen-2', url: 'https://target.example' },
    };
    expect(validateHandoverManagementJob(job)).toBe(true);
    expect(validateHandoverManagementReply({ status: 'accepted' })).toBe(true);
    expect(validateHandoverManagementReply({ status: 'unknown' })).toBe(false);

    const missingGeneration = structuredClone(job);
    delete (missingGeneration.source as Partial<typeof job.source>).generation;
    expect(validateHandoverManagementJob(missingGeneration)).toBe(false);

    const outOfRangeShard = structuredClone(job);
    outOfRangeShard.target.shard = 32;
    expect(validateHandoverManagementJob(outOfRangeShard)).toBe(false);

    const withPrivateData = { ...structuredClone(job), checkpoint: { rooms: [] } };
    expect(validateHandoverManagementJob(withPrivateData)).toBe(true);
    expect(withPrivateData).not.toHaveProperty('checkpoint');
  });
});
