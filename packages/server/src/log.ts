import { createHmac } from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;
export type LogSink = (line: string, level: LogLevel) => void;

export interface LogRecord extends LogFields {
  level: LogLevel;
  event: string;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_MESSAGE = 300;
const MAX_STACK_FRAMES = 8;

export interface LogConfiguration {
  level: LogLevel;
  sink: LogSink;
  /** Read on every line, so fields such as the handover generation stay current. */
  context?: () => LogFields;
  /** Keyed so logs can link one account's attempts without ever holding its owner ID. */
  tagKey?: Uint8Array;
}

// Silent until main.ts configures it, which keeps unit tests quiet unless they capture.
let configuration: LogConfiguration = { level: 'error', sink: () => {} };
let silent = true;

export function configureLog(next: LogConfiguration): void {
  configuration = next;
  silent = false;
}

export function logLevelFrom(value: string | undefined): LogLevel {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error' ? value : 'info';
}

export const consoleSink: LogSink = (line, level) => {
  (level === 'warn' || level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
};

function write(level: LogLevel, event: string, fields?: LogFields): void {
  if (silent || LEVELS[level] < LEVELS[configuration.level]) return;
  let line: string;
  try {
    line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...configuration.context?.(), ...fields });
  } catch {
    line = JSON.stringify({ ts: new Date().toISOString(), level, event, unserializable: true });
  }
  try {
    configuration.sink(line, level);
  } catch {
    // Logging must never break the request or match it describes.
  }
}

export const log = {
  debug: (event: string, fields?: LogFields) => write('debug', event, fields),
  info: (event: string, fields?: LogFields) => write('info', event, fields),
  warn: (event: string, fields?: LogFields) => write('warn', event, fields),
  error: (event: string, fields?: LogFields) => write('error', event, fields),
  enabled: (level: LogLevel) => !silent && LEVELS[level] >= LEVELS[configuration.level],
  /** A 12-hex pseudonym for a private owner ID, or undefined when no key is configured. */
  tag: (ownerId: string | undefined): string | undefined => ownerId && configuration.tagKey
    ? createHmac('sha256', configuration.tagKey).update(ownerId).digest('hex').slice(0, 12)
    : undefined,
};

/** Test helper: records parsed lines until restored. */
export function captureLogs(level: LogLevel = 'debug', tagKey?: Uint8Array): { records: LogRecord[]; restore: () => void } {
  const previous = configuration;
  const wasSilent = silent;
  const records: LogRecord[] = [];
  configureLog({ level, sink: (line) => records.push(JSON.parse(line) as LogRecord), ...(tagKey ? { tagKey } : {}) });
  return {
    records,
    restore: () => {
      configuration = previous;
      silent = wasSilent;
    },
  };
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// Score document IDs embed the owner ID, and Cosmos errors can quote the request URI.
const OWNER_ID = /acct:[A-Za-z0-9_-]{43}/g;

function redact(text: string): string {
  return text.replace(OWNER_ID, 'acct:[redacted]').replace(/profile(?::|%3a)[A-Za-z0-9_-]{22}/gi, 'profile:[redacted]');
}

function numberOrString(value: unknown): number | string | undefined {
  return typeof value === 'number' || typeof value === 'string' ? value : undefined;
}

/**
 * The safe parts of an error. SyntaxError messages are dropped because JSON.parse quotes
 * the input it rejected, which can be a request body.
 */
export function errorFields(error: unknown, depth = 0): LogFields {
  if (!(error instanceof Error)) return { error: typeof error };
  const detail = error as Error & { code?: unknown; statusCode?: unknown; substatus?: unknown; retryAfterInMs?: unknown };
  const frames = (error.stack ?? '').split('\n').filter((line) => line.trimStart().startsWith('at ')).slice(0, MAX_STACK_FRAMES);
  const fields: LogFields = { error: error.name };
  const code = numberOrString(detail.code);
  if (code !== undefined) fields.code = code;
  const statusCode = numberOrString(detail.statusCode);
  if (statusCode !== undefined) fields.statusCode = statusCode;
  const substatus = numberOrString(detail.substatus);
  if (substatus !== undefined) fields.substatus = substatus;
  if (typeof detail.retryAfterInMs === 'number') fields.retryAfterMs = detail.retryAfterInMs;
  if (!(error instanceof SyntaxError)) fields.message = truncate(redact(error.message), MAX_MESSAGE);
  if (frames.length > 0) fields.stack = redact(frames.map((line) => line.trim()).join(' | '));
  if (error.cause !== undefined && depth === 0) fields.cause = errorFields(error.cause, 1);
  return fields;
}
