import { AsyncLocalStorage } from 'node:async_hooks';
import diagnostics from 'node:diagnostics_channel';

/**
 * Counts the HTTP requests made inside one provider operation, whichever client the SDK uses, so that
 * retries an SDK does on its own show up in the raw data.
 *
 * Limits: gRPC (Modal) shows as HTTP/2 streams where Node reports them, and native transports
 * (Isorun's optional HTTP/3 module) are not visible at all.
 */
interface Seen {
  method: string;
  target: string;
}
const store = new AsyncLocalStorage<Seen[]>();
let installed = false;

function push(method: unknown, target: string): void {
  store.getStore()?.push({ method: typeof method === 'string' ? method.toUpperCase() : 'GET', target });
}

function install(): void {
  if (installed) return;
  installed = true;
  diagnostics.subscribe('undici:request:create', (m) => {
    const r = (m as { request: { method?: string; origin?: string; path?: string } }).request;
    push(r.method, `${String(r.origin)}${(r.path ?? '').split('?')[0]}`);
  });
  diagnostics.subscribe('http.client.request.start', (m) => {
    const r = (m as { request: { method?: string; host?: string; path?: string } }).request;
    push(r.method, `${r.host ?? ''}${(r.path ?? '').split('?')[0]}`);
  });
  diagnostics.subscribe('http2.client.stream.start', (m) => {
    const h = (m as { headers?: Record<string, string> }).headers ?? {};
    push(h[':method'], `${h[':authority'] ?? ''}${(h[':path'] ?? '').split('?')[0]}`);
  });
}

export interface NetCount {
  requests: number;
  /** Repeats of the same non-GET request inside one operation. */
  suspectedRetries: number;
}

export async function countRequests<T>(fn: () => Promise<T>): Promise<{ result: PromiseSettledResult<T>; net: NetCount }> {
  install();
  const seen: Seen[] = [];
  const [result] = await store.run(seen, () => Promise.allSettled([Promise.resolve().then(fn)]));
  const counts = new Map<string, number>();
  for (const s of seen) {
    if (s.method === 'GET' || s.method === 'HEAD' || s.method === 'OPTIONS') continue;
    const k = `${s.method} ${s.target}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let suspectedRetries = 0;
  for (const n of counts.values()) suspectedRetries += n - 1;
  return { result, net: { requests: seen.length, suspectedRetries } };
}
