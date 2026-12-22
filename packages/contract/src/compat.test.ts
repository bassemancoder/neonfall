import { describe, expect, it } from 'vitest';
import {
  compareContracts, contractsEqual, findCompatibilityBaseline, readAllowlist,
  readCurrentContract, selectCompatibilityBaseline,
} from '../scripts/compat.mjs';
import type { CompatibilityAllowEntry, ContractDocument } from '../scripts/compat.mjs';

type Schema = boolean | Record<string, unknown>;

function contract(definitions: Record<string, Schema>, direction: 'inbound' | 'outbound' = 'inbound'): ContractDocument {
  return {
    schema: { $defs: definitions },
    clientMessages: direction === 'inbound' ? ['Payload'] : [],
    serverMessages: direction === 'outbound' ? ['Payload'] : [],
    operations: [],
  };
}

function compare(oldSchema: Schema, newSchema: Schema, direction: 'inbound' | 'outbound' = 'inbound') {
  const baseline = contract({ Payload: oldSchema }, direction);
  const current = contract({ Payload: newSchema }, direction);
  return compareContracts(baseline, current);
}

function expectBreaking(result: ReturnType<typeof compareContracts>, direction?: 'inbound' | 'outbound') {
  expect(result.compatible).toBe(false);
  expect(result.diagnostics.some((item) => item.severity === 'breaking' && (!direction || item.direction === direction))).toBe(true);
}

describe('contract compatibility', () => {
  it('rejects every inbound narrowing called out by the wire policy', () => {
    const cases: Array<[string, Schema, Schema]> = [
      ['new required property', { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
        { type: 'object', properties: { value: { type: 'string' }, next: { type: 'string' } }, required: ['next'], additionalProperties: false }],
      ['enum narrowing', { type: 'string', enum: ['a', 'b'] }, { type: 'string', enum: ['a'] }],
      ['minimum narrowing', { type: 'integer', minimum: 1 }, { type: 'integer', minimum: 2 }],
      ['maximum narrowing', { type: 'integer', maximum: 10 }, { type: 'integer', maximum: 9 }],
      ['multipleOf narrowing', { type: 'integer', multipleOf: 2 }, { type: 'integer', multipleOf: 4 }],
      ['minimum string length', { type: 'string', minLength: 1 }, { type: 'string', minLength: 2 }],
      ['maximum string length', { type: 'string', maxLength: 10 }, { type: 'string', maxLength: 9 }],
      ['string pattern', { type: 'string', pattern: '^a' }, { type: 'string', pattern: '^b' }],
      ['minimum array length', { type: 'array', items: true, minItems: 1 }, { type: 'array', items: true, minItems: 2 }],
      ['maximum array length', { type: 'array', items: true, maxItems: 10 }, { type: 'array', items: true, maxItems: 9 }],
      ['type narrowing', { type: ['string', 'integer'] }, { type: 'string' }],
      ['newly forbidden property value', { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
        { type: 'object', properties: { value: false }, additionalProperties: false }],
      ['new optional forbidden property', { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
        { type: 'object', properties: { value: { type: 'string' }, traceHint: false }, additionalProperties: false }],
      ['exclusive lower bound', { type: 'number', minimum: 2 }, { type: 'number', exclusiveMinimum: 2 }],
    ];
    for (const [label, before, after] of cases) {
      const result = compare(before, after);
      expect(result.compatible, label).toBe(false);
      expect(result.diagnostics.some((item) => item.direction === 'inbound' && item.severity === 'breaking'), label).toBe(true);
    }
  });

  it('warns when an optional inbound property is removed, but keeps compatibility', () => {
    const result = compare(
      { type: 'object', properties: { old: { type: 'string' } }, additionalProperties: false },
      { type: 'object', properties: {}, additionalProperties: false },
    );
    expect(result.compatible).toBe(true);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', direction: 'inbound' }));
  });

  it('treats removal of a released HTTP operation as breaking in both directions', () => {
    const baseline = contract({});
    baseline.operations = [{ operationId: 'read', method: 'GET', path: '/value', request: null, responses: { '200': null } }];
    const current = contract({});
    current.operations = [];
    expectBreaking(compareContracts(baseline, current), 'inbound');
    expectBreaking(compareContracts(baseline, current), 'outbound');
  });

  it('rejects removal of an inbound discriminated message branch', () => {
    const branch = (tag: string) => ({
      type: 'object', properties: { type: { const: tag } }, required: ['type'], additionalProperties: false,
    });
    const before = {
      type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('ready'), branch('join')],
    };
    const after = {
      type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('ready')],
    };
    expectBreaking(compare(before, after), 'inbound');
  });

  it('rejects outbound property, requiredness, type, enum, and discriminator widening', () => {
    const cases: Array<[Schema, Schema]> = [
      [{ type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
        { type: 'object', properties: {}, additionalProperties: false }],
      [{ type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
        { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false }],
      [{ type: 'string' }, { type: ['string', 'integer'] }],
      [{ type: 'string', enum: ['a'] }, { type: 'string', enum: ['a', 'b'] }],
    ];
    for (const [before, after] of cases) expectBreaking(compare(before, after, 'outbound'), 'outbound');

    const branch = (tag: string) => ({
      type: 'object', properties: { type: { const: tag } }, required: ['type'], additionalProperties: false,
    });
    expectBreaking(compare({
      type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('ready')],
    }, {
      type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('ready'), branch('new')],
    }, 'outbound'), 'outbound');
  });

  it('rejects outbound widening of numeric, string, array, object, and additional-property constraints', () => {
    const cases: Array<[string, Schema, Schema]> = [
      ['minimum', { type: 'number', minimum: 2 }, { type: 'number', minimum: 1 }],
      ['maximum', { type: 'number', maximum: 10 }, { type: 'number', maximum: 11 }],
      ['multipleOf', { type: 'number', multipleOf: 4 }, { type: 'number', multipleOf: 2 }],
      ['minimum string length', { type: 'string', minLength: 2 }, { type: 'string', minLength: 1 }],
      ['maximum string length', { type: 'string', maxLength: 8 }, { type: 'string', maxLength: 9 }],
      ['string pattern', { type: 'string', pattern: '^a' }, { type: 'string' }],
      ['minimum array length', { type: 'array', minItems: 2 }, { type: 'array', minItems: 1 }],
      ['maximum array length', { type: 'array', maxItems: 8 }, { type: 'array', maxItems: 9 }],
      ['unique items', { type: 'array', uniqueItems: true }, { type: 'array', uniqueItems: false }],
      ['minimum object properties', { type: 'object', minProperties: 2, additionalProperties: true },
        { type: 'object', minProperties: 1, additionalProperties: true }],
      ['maximum object properties', { type: 'object', maxProperties: 8, additionalProperties: true },
        { type: 'object', maxProperties: 9, additionalProperties: true }],
      ['additional properties forbidden', { type: 'object', additionalProperties: false },
        { type: 'object', additionalProperties: true }],
      ['property-name pattern', { type: 'object', propertyNames: { type: 'string', pattern: '^a' }, additionalProperties: true },
        { type: 'object', propertyNames: { type: 'string' }, additionalProperties: true }],
      ['forbidden property becomes allowed', { type: 'object', properties: { value: false }, additionalProperties: false },
        { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false }],
      ['tuple branch', { type: 'array', prefixItems: [], items: false, minItems: 0 },
        { type: 'array', prefixItems: [{ type: 'string' }], items: false, minItems: 1 }],
    ];
    for (const [label, before, after] of cases) {
      const result = compare(before, after, 'outbound');
      expect(result.compatible, label).toBe(false);
      expect(result.diagnostics.some((item) => item.direction === 'outbound' && item.severity === 'breaking'), label).toBe(true);
    }
  });

  it('accepts inbound widening and additive optional fields', () => {
    const result = compare(
      { type: 'object', properties: { value: { type: 'string', minLength: 2 } }, additionalProperties: false },
      { type: 'object', properties: { value: { type: 'string', minLength: 1 }, extra: { type: 'boolean' } }, additionalProperties: false },
    );
    expect(result.compatible).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it('rejects a new inbound property that references a forbidden definition', () => {
    const payload = (properties: Record<string, Schema>) => ({ type: 'object', properties, additionalProperties: false });
    const baseline = contract({ Payload: payload({ value: { type: 'string' } }) });
    const current = contract({
      Payload: payload({ value: { type: 'string' }, ownerId: { $ref: '#/$defs/Forbidden' } }),
      Forbidden: false,
    });
    expectBreaking(compareContracts(baseline, current), 'inbound');
  });

  it('compares changed HTTP request and response definition references', () => {
    const baseline = contract({ OldRequest: { type: 'string' }, OldResponse: { type: 'string' } });
    baseline.operations = [{ operationId: 'post', method: 'POST', path: '/value', request: 'OldRequest', responses: { '200': 'OldResponse' } }];
    const current = contract({
      OldRequest: { type: 'string' }, NewRequest: { type: 'integer' },
      OldResponse: { type: 'string' }, NewResponse: { type: ['string', 'integer'] },
    });
    current.operations = [{ operationId: 'post', method: 'POST', path: '/value', request: 'NewRequest', responses: { '200': 'NewResponse' } }];
    expectBreaking(compareContracts(baseline, current), 'inbound');
    expectBreaking(compareContracts(baseline, current), 'outbound');
  });

  it('detects removed and added branches on the actual message union definitions', () => {
    const branch = (tag: string) => ({
      type: 'object', properties: { type: { const: tag } }, required: ['type'], additionalProperties: false,
    });
    const before = contract({
      ClientMessage: { type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('ready'), branch('join')] },
      ServerMessage: { type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('room')] },
    });
    before.clientMessages = [];
    before.serverMessages = [];
    const current = contract({
      ClientMessage: { type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('ready')] },
      ServerMessage: { type: 'object', discriminator: { propertyName: 'type' }, oneOf: [branch('room'), branch('new')] },
    });
    current.clientMessages = [];
    current.serverMessages = [];
    const result = compareContracts(before, current);
    expectBreaking(result, 'inbound');
    expectBreaking(result, 'outbound');
  });

  it('checks item schemas, tuple positions, anyOf, const, and property-name constraints', () => {
    const inboundCases: Array<[string, Schema, Schema]> = [
      ['array item type', { type: 'array', items: { type: 'string' } }, { type: 'array', items: { type: 'integer' } }],
      ['tuple position removal', { type: 'array', prefixItems: [{ type: 'string' }], items: false, minItems: 1 },
        { type: 'array', prefixItems: [], items: false, minItems: 0 }],
      ['anyOf branch removal', { anyOf: [{ const: 'a' }, { const: 'b' }] }, { anyOf: [{ const: 'a' }] }],
      ['const narrowing', { const: 'a' }, { const: 'b' }],
      ['property-name pattern', { type: 'object', propertyNames: { type: 'string' }, additionalProperties: true },
        { type: 'object', propertyNames: { type: 'string', pattern: '^x' }, additionalProperties: true }],
      ['additional-property schema', { type: 'object', additionalProperties: { type: ['string', 'integer'] } },
        { type: 'object', additionalProperties: { type: 'string' } }],
    ];
    for (const [label, before, after] of inboundCases) {
      const result = compare(before, after);
      expect(result.compatible, label).toBe(false);
      expect(result.diagnostics.some((item) => item.direction === 'inbound' && item.severity === 'breaking'), label).toBe(true);
    }

    const outboundCases: Array<[string, Schema, Schema]> = [
      ['array item type', { type: 'array', items: { type: 'string' } }, { type: 'array', items: { type: ['string', 'integer'] } }],
      ['tuple position addition', { type: 'array', prefixItems: [], items: false, minItems: 0 },
        { type: 'array', prefixItems: [{ type: 'string' }], items: false, minItems: 1 }],
      ['anyOf branch addition', { anyOf: [{ const: 'a' }] }, { anyOf: [{ const: 'a' }, { const: 'b' }] }],
      ['const widening', { const: 'a' }, { enum: ['a', 'b'] }],
      ['property-name pattern removal', { type: 'object', propertyNames: { type: 'string', pattern: '^x' }, additionalProperties: true },
        { type: 'object', propertyNames: { type: 'string' }, additionalProperties: true }],
    ];
    for (const [label, before, after] of outboundCases) {
      const result = compare(before, after, 'outbound');
      expect(result.compatible, label).toBe(false);
      expect(result.diagnostics.some((item) => item.direction === 'outbound' && item.severity === 'breaking'), label).toBe(true);
    }
  });

  it('applies directional allowlist entries and rejects stale ones', () => {
    const before = { type: 'object', properties: { value: { type: 'string', enum: ['a'] } }, additionalProperties: false };
    const after = { type: 'object', properties: { value: { type: 'string', enum: ['a', 'b'] } }, additionalProperties: false };
    const allowance: CompatibilityAllowEntry = {
      path: 'definitions/Payload/properties/value', direction: 'outbound', reason: 'downgraded for N-1 clients by serializer',
    };
    expect(compareContracts(contract({ Payload: before }, 'outbound'), contract({ Payload: after }, 'outbound'), [allowance]).compatible).toBe(true);
    const stale = compareContracts(contract({ Payload: before }), contract({ Payload: before }), [{
      path: 'definitions/Absent', direction: 'inbound', reason: 'no longer needed',
    }]);
    expectBreaking(stale);
    expect(stale.diagnostics.some((item) => item.message.includes('stale allowlist'))).toBe(true);
  });

  it('walks recursive references once and still detects changes below a cycle', () => {
    const before = {
      type: 'object', properties: { value: { type: 'string' }, next: { $ref: '#/$defs/Payload' } }, additionalProperties: false,
    };
    const same = compare(before, before);
    expect(same.compatible).toBe(true);
    const changed = {
      type: 'object', properties: { value: { type: 'string', enum: ['x'] }, next: { $ref: '#/$defs/Payload' } }, additionalProperties: false,
    };
    expectBreaking(compare(before, changed));
  });

  it('compares wire surfaces while ignoring schema annotations', () => {
    const baseline = contract({ Payload: {
      type: 'object', description: 'Old description', 'x-display': 'old',
      properties: { value: { type: 'string', title: 'Old title' } }, additionalProperties: false,
    } });
    const annotated = contract({ Payload: {
      type: 'object', description: 'New description', 'x-display': 'new',
      properties: { value: { type: 'string', title: 'New title' } }, additionalProperties: false,
    } });
    expect(contractsEqual(baseline, annotated)).toBe(true);
    const payload = annotated.schema.$defs.Payload as { properties: { value: { type: string } } };
    payload.properties.value.type = 'integer';
    expect(contractsEqual(baseline, annotated)).toBe(false);
  });

  it('keeps properties and literals whose names look like annotations', () => {
    const payload = (descriptionType: string, literal: string) => contract({ Payload: {
      type: 'object',
      properties: { description: { type: descriptionType }, kind: { const: { title: literal } } },
      additionalProperties: false,
    } });
    expect(contractsEqual(payload('string', 'a'), payload('string', 'a'))).toBe(true);
    expect(contractsEqual(payload('string', 'a'), payload('integer', 'a'))).toBe(false);
    expect(contractsEqual(payload('string', 'a'), payload('string', 'b'))).toBe(false);
    const withoutField = contract({ Payload: { type: 'object', properties: {}, additionalProperties: false } });
    expect(contractsEqual(withoutField, payload('string', 'a'))).toBe(false);
  });

  it('compares HTTP parameters, their requiredness and schemas', () => {
    const withScope = (required: boolean, schema: Schema = { $ref: '#/$defs/Scope' }) => {
      const document = contract({ Scope: { type: 'string', enum: ['solo', 'versus'] } });
      document.clientMessages = [];
      document.operations = [{ operationId: 'read', method: 'GET', path: '/board',
        parameters: [{ name: 'scope', in: 'query', required, schema }], request: null, responses: { '200': null } }];
      return document;
    };
    expect(compareContracts(withScope(false), withScope(false)).diagnostics).toEqual([]);
    expect(compareContracts(withScope(true), withScope(false)).compatible).toBe(true);
    expectBreaking(compareContracts(withScope(false), withScope(true)), 'inbound');
    expectBreaking(compareContracts(withScope(false), withScope(false, { type: 'string', enum: ['solo'] })), 'inbound');
    expect(contractsEqual(withScope(false), withScope(true))).toBe(false);

    const unchecked = withScope(false);
    delete unchecked.operations![0]!.parameters;
    const result = compareContracts(unchecked, withScope(true));
    expect(result.compatible).toBe(true);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', path: 'operations/GET /board/parameters' }));

    const added = withScope(false);
    added.operations![0]!.parameters!.push({ name: 'X-Device-Id', in: 'header', required: true, schema: { type: 'string' } });
    expectBreaking(compareContracts(withScope(false), added), 'inbound');
  });

  it('selects the oldest admitted baseline only after reaching the newest contract', () => {
    const newest = contract({ Payload: { type: 'string' } }) as ContractDocument & { protocolVersion: number };
    newest.protocolVersion = readCurrentContract().protocolVersion!;
    const minimum = contract({ Payload: { type: 'string' } }) as ContractDocument & { protocolVersion: number };
    minimum.protocolVersion = newest.protocolVersion - 1;
    const current = contract({ Payload: { type: 'string' } });
    expect(selectCompatibilityBaseline(current, newest, minimum)).toBe(minimum);

    const pending = contract({ Payload: { type: 'integer' } });
    expect(selectCompatibilityBaseline(pending, newest, minimum)).toBe(newest);
    expect(selectCompatibilityBaseline(current, newest, null)).toBe(newest);
  });

  it('accepts the checked-in release baseline against current generated contracts', () => {
    const baseline = findCompatibilityBaseline();
    expect(baseline).not.toBeNull();
    const result = compareContracts(baseline!, readCurrentContract(), readAllowlist());
    expect(result.compatible).toBe(true);
    expect(result.diagnostics.filter((item) => item.path.endsWith('/parameters'))).toEqual([]);
  });
});