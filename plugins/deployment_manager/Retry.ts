export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  isRetryable?: (error: unknown) => boolean;
  onRetry?: (error: unknown, delayMs: number) => void;
}

interface TransportError {
  code?: string | number;
  status?: number;
  statusCode?: number;
  response?: { status?: number };
  error?: unknown;
  cause?: unknown;
  serverError?: unknown;
  parent?: unknown;
}

function* errorChain(error: unknown): Iterable<TransportError> {
  const pending = [error];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    const details = item as TransportError;
    yield details;
    pending.push(details.cause, details.error, details.serverError, details.parent);
  }
}

function statusOf(error: TransportError): number | undefined {
  return error.response?.status ?? error.status ?? error.statusCode;
}

export function isRateLimited(error: unknown): boolean {
  return Array.from(errorChain(error)).some(item => statusOf(item) === 429);
}

const transientCodes = new Set([
  'NETWORK_ERROR', 'TIMEOUT', 'ERR_NETWORK', 'ECONNABORTED', 'ECONNRESET',
  'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

const permanentCodes = new Set([
  'CALL_EXCEPTION', 'UNPREDICTABLE_GAS_LIMIT', 'INSUFFICIENT_FUNDS',
  'INVALID_ARGUMENT', 'UNSUPPORTED_OPERATION', 'ACTION_REJECTED',
]);

const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);

export function isTransientReadError(error: unknown): boolean {
  const errors = Array.from(errorChain(error));
  if (errors.some(item => typeof item.code === 'string' && permanentCodes.has(item.code))) return false;
  const status = errors.map(statusOf).find(value => value !== undefined);
  if (status !== undefined) return transientStatuses.has(status);
  return errors.some(item => typeof item.code === 'string' && transientCodes.has(item.code));
}

export async function withRetry<T>(read: () => Promise<T>, {
  retries = 3,
  baseDelayMs = 500,
  maxDelayMs = 10_000,
  isRetryable = isTransientReadError,
  onRetry,
}: RetryOptions = {}): Promise<T> {
  if (!Number.isSafeInteger(retries) || retries < 0) throw new RangeError('retries must be a non-negative integer');

  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= retries || !isRetryable(error)) throw error;

      const maxDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delay = Math.round(maxDelay * (0.5 + Math.random() / 2));
      onRetry?.(error, delay);
      await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
  }
}

export async function withTimeout<T>(read: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`Read timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' });
      reject(error);
      controller.abort();
    }, timeoutMs);
  });

  try {
    return await Promise.race([read(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
