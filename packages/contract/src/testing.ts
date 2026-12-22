import Ajv2020 from 'ajv/dist/2020.js';
import schema from './generated/schema.json';
import type { Definitions } from './generated/types';
import type { Validator } from './validator';

const CONTRACT_ID = 'https://neonfall.local/contract';
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, discriminator: true, allErrors: true });
ajv.addKeyword({ keyword: 'x-readonly', schemaType: 'boolean', valid: true });
ajv.addSchema(schema);

/** Test-only: rejects undeclared fields instead of stripping them, to catch leaks in server output. */
export function strictValidator<N extends keyof Definitions>(name: N): Validator<Definitions[N]> {
  const validate = ajv.getSchema(`${CONTRACT_ID}#/$defs/${name}`);
  if (!validate) throw new Error(`Unknown contract definition ${name}`);
  return validate as unknown as Validator<Definitions[N]>;
}

export function assertMatches<N extends keyof Definitions>(name: N, value: unknown): asserts value is Definitions[N] {
  const validate = strictValidator(name);
  if (!validate(value)) {
    throw new Error(`${name} contract violation: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}
