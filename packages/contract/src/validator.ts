export interface ValidationError {
  instancePath: string;
  schemaPath: string;
  keyword: string;
  params: Record<string, unknown>;
  message?: string;
}

/**
 * A precompiled validator. It strips fields a schema does not declare, so the value it
 * approves holds only known fields; forbidden fields and unknown enum values still fail.
 */
export interface Validator<T> {
  (value: unknown): value is T;
  errors?: ValidationError[] | null;
}
