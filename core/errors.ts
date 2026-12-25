import type { AttemptError, Status } from './types.ts';

export class BenchError extends Error {
  readonly status: Status;
  readonly providerCode: string | null;
  readonly httpStatus: number | null;
  constructor(status: Status, message: string, opts: { cause?: unknown; code?: string | null; httpStatus?: number | null } = {}) {
    super(message, { cause: opts.cause });
    this.name = new.target.name;
    this.status = status;
    this.providerCode = opts.code ?? null;
    this.httpStatus = opts.httpStatus ?? null;
  }
}

export class ProviderError extends BenchError {
  constructor(message: string, opts: { cause?: unknown; code?: string | null; httpStatus?: number | null } = {}) {
    super('failed', message, opts);
  }
}
export class QuotaError extends BenchError {
  constructor(message: string, opts: { cause?: unknown; code?: string | null; httpStatus?: number | null } = {}) {
    super('quota', message, opts);
  }
}
export class UnsupportedError extends BenchError {
  constructor(message: string) {
    super('unsupported', message);
  }
}
export class TimeoutError extends BenchError {
  constructor(message: string) {
    super('timeout', message);
  }
}
export class SkipError extends BenchError {
  constructor(message: string) {
    super('skipped', message);
  }
}
export class HarnessError extends BenchError {
  constructor(message: string, opts: { cause?: unknown } = {}) {
    super('harness_error', message, opts);
  }
}
/** The run must stop: a cap would be exceeded. */
export class BudgetError extends BenchError {
  constructor(message: string) {
    super('skipped', message);
  }
}

function prop(e: unknown, keys: string[]): unknown {
  if (typeof e !== 'object' || e === null) return undefined;
  for (const k of keys) {
    const v = (e as Record<string, unknown>)[k];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

/** Reads the HTTP status and code that SDK errors carry under various names. */
export function errorFacts(e: unknown): { httpStatus: number | null; code: string | null } {
  // Our own errors have a `status` too, but it is a word. Take the first value that is a number.
  const s = [...['httpStatus', 'status', 'statusCode'].map((k) => prop(e, [k])), prop(prop(e, ['response']), ['status', 'statusCode'])].find((v) => typeof v === 'number');
  const c = prop(e, ['code', 'providerCode', 'errorCode']);
  return { httpStatus: typeof s === 'number' ? s : null, code: typeof c === 'string' ? c : null };
}

const QUOTA_CODE = /quota|limit|concurren|insufficient|payment|billing|capacity_reached/i;

/**
 * Wraps an SDK error raised by a provider call. 402 and 429 are account limits, so they become
 * `quota` and stay separate from capacity failures (5xx).
 */
export function fromProvider(operation: string, e: unknown): BenchError {
  if (e instanceof BenchError) return e;
  const { httpStatus, code } = errorFacts(e);
  const name = e instanceof Error ? e.name : 'Error';
  const msg = `${operation}: ${e instanceof Error ? e.message : String(e)}`;
  const opts = { cause: e, code: code ?? name, httpStatus };
  if (httpStatus === 429 || httpStatus === 402 || name === 'RateLimitError') return new QuotaError(msg, opts);
  if ((httpStatus === null || httpStatus < 500) && code && QUOTA_CODE.test(code)) return new QuotaError(msg, opts);
  if (/timeout/i.test(name) || code === 'ETIMEDOUT') return new BenchError('timeout', msg, opts);
  return new ProviderError(msg, opts);
}

export async function providerCall<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw fromProvider(operation, e);
  }
}

/** Anything that is not a BenchError is a bug in our code, and must not count against a provider. */
export function classify(e: unknown): { status: Status; error: AttemptError } {
  if (e instanceof BenchError) {
    return { status: e.status, error: { type: e.name, message: e.message, provider_code: e.providerCode, http_status: e.httpStatus } };
  }
  const name = e instanceof Error ? e.name : 'Error';
  return {
    status: 'harness_error',
    error: { type: name, message: e instanceof Error ? e.message : String(e), provider_code: null, http_status: null },
  };
}
