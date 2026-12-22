import { errorFields, log } from './log';

/** Each Cosmos attempt, including the SDK's own internal retries, ends after this long. */
export const COSMOS_ATTEMPT_MS = 5_000;
/** Attempts for reads, queries and deletes that are safe to repeat. */
export const COSMOS_SAFE_ATTEMPTS = 3;

export interface CosmosCallOptions {
  abortSignal: AbortSignal;
}

export interface CosmosRetryOptions {
  attempts?: number;
  /** Stops retrying once another attempt could not finish before this `now()` value. */
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Names the call in retry logs; never a document id, which can contain an owner id. */
  label?: string;
}

const TRANSIENT_STATUS = new Set([408, 449, 500, 502, 503, 504]);
const TRANSIENT_NETWORK = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

/** Timeouts, aborts, dropped connections and server-side 5xx; never a conflict, a missing item or throttling the SDK already retried. */
export function isTransientCosmosError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, code, statusCode } = error as { name?: unknown; code?: unknown; statusCode?: unknown };
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'TimeoutError') return true;
  if (typeof code === 'string' && TRANSIENT_NETWORK.has(code)) return true;
  const status = typeof code === 'number' ? code : typeof statusCode === 'number' ? statusCode : undefined;
  return status !== undefined && TRANSIENT_STATUS.has(status);
}

/** One Cosmos call that gives up after `timeoutMs`; the abort reaches the SDK's own retries too. */
export async function cosmosAttempt<T>(
  operation: (options: CosmosCallOptions) => Promise<T>, timeoutMs = COSMOS_ATTEMPT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await operation({ abortSignal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Repeats a call that is safe to repeat while it fails transiently, with a short jittered pause. */
export async function retryCosmos<T>(
  operation: (options: CosmosCallOptions) => Promise<T>, options: CosmosRetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? COSMOS_SAFE_ATTEMPTS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    try {
      return await cosmosAttempt(operation);
    } catch (error) {
      const pause = Math.round(Math.min(1_000, 100 * 2 ** (attempt - 1)) * (0.5 + random() * 0.5));
      const outOfTime = options.deadline !== undefined && now() + pause + COSMOS_ATTEMPT_MS > options.deadline;
      if (attempt >= attempts || outOfTime || !isTransientCosmosError(error)) throw error;
      log.info('cosmosRetry', { call: options.label ?? 'cosmos', attempt, ...errorFields(error) });
      await sleep(pause);
    }
  }
}
