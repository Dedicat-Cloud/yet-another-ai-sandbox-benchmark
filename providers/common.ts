import { now, sleep } from '../core/clock.ts';
import { errorFacts, HarnessError, providerCall, TimeoutError } from '../core/errors.ts';
import type { Size } from '../core/types.ts';

/** Keys come from the environment only. The error names the variable, never its value. */
export function needEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new HarnessError(`${name} is not set`);
  return v;
}

export function isNotFound(e: unknown): boolean {
  const { httpStatus, code } = errorFacts(e);
  return httpStatus === 404 || httpStatus === 410 || code === 'not_found' || (e instanceof Error && /NotFound/.test(e.name));
}

/** Deleting something that is already gone is a success. */
export async function gone(operation: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (!isNotFound(e)) await providerCall(operation, () => Promise.reject(e instanceof Error ? e : new Error(String(e))));
  }
}

/** Polls at a fixed short interval, so the measured wait is at most this much too long. */
export const POLL_MS = 200;

export async function pollUntil<T>(what: string, timeoutMs: number, fn: () => Promise<T | undefined>): Promise<T> {
  const t0 = now();
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (now() - t0 > timeoutMs) throw new TimeoutError(`${what} took longer than ${timeoutMs} ms`);
    await sleep(POLL_MS);
  }
}

/** The smallest size sold that covers the request. */
export function atLeast(sizes: readonly Size[], want: Size): Size {
  const s = [...sizes].sort((a, b) => a.vcpus - b.vcpus || a.memGiB - b.memGiB).find((x) => x.vcpus >= want.vcpus && x.memGiB >= want.memGiB);
  if (!s) throw new HarnessError(`No size covers ${want.vcpus} vCPU / ${want.memGiB} GiB`);
  return s;
}

export const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

export async function streamToBytes(s: AsyncIterable<unknown>): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(typeof c === 'string' ? Buffer.from(c) : Buffer.from(c as Uint8Array));
  return Buffer.concat(parts);
}
