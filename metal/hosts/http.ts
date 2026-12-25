import { providerCall } from '../../core/errors.ts';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 400)}`);
    this.name = 'HttpError';
    this.status = status;
    this.code = /"(?:code|errorCode|class)"\s*:\s*"([^"]+)"/.exec(body)?.[1] ?? null;
  }
}

/** One request, no retries: sending an order twice would buy two servers. */
export function send<T>(what: string, method: string, url: string, headers: Record<string, string>, body?: string): Promise<T> {
  return providerCall(what, async () => {
    const r = await fetch(url, { method, headers, signal: AbortSignal.timeout(60_000), redirect: 'error', ...(body === undefined ? {} : { body }) });
    const text = await r.text();
    if (!r.ok) throw new HttpError(r.status, text);
    return (text ? JSON.parse(text) : null) as T;
  });
}
