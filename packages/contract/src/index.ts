import type { Validator } from './validator';

export type { ValidationError, Validator } from './validator';
export { operations, type OperationId } from './generated/operations';
export { clientMessages, serverMessages } from './generated/messages';

/** Returns the validated value, with undeclared fields removed in place, or null. */
export function parseWith<T>(validate: Validator<T>, value: unknown): T | null {
  return validate(value) ? value : null;
}

export function describeErrors(validate: Validator<unknown>): string {
  const errors = validate.errors ?? [];
  return errors.map((error) => `${error.instancePath || '/'} ${error.message ?? error.keyword}`).join('; ');
}
