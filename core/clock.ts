import { TimeoutError } from './errors.ts';

/** Monotonic controller time. The only clock used for durations. */
export const now = (): number => performance.now();

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = now();
  const value = await fn();
  return { value, ms: now() - t0 };
}

/**
 * Rejects after `ms`. The underlying promise keeps running, because most SDKs cannot cancel a request,
 * so `onLate` receives its value if it settles afterwards. That is how late sandboxes get destroyed.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string, onLate?: (v: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      reject(new TimeoutError(`${what} exceeded ${ms} ms`));
    }, ms);
    p.then(
      (v) => {
        if (done) return onLate?.(v);
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        if (done) return;
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
