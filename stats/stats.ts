import { rng } from '../core/rng.ts';

/** Linear interpolation between closest ranks (type 7, the default in R and NumPy). */
export function percentile(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  const a = s[lo] as number;
  const b = s[Math.min(lo + 1, s.length - 1)] as number;
  return a + (b - a) * (i - lo);
}

export const MIN_P99_SAMPLES = 500;

export interface Summary {
  n: number;
  min: number | null;
  p50: number | null;
  p95: number | null;
  /** null below 500 successful samples. */
  p99: number | null;
  max: number | null;
  p50_ci95: [number, number] | null;
  p95_ci95: [number, number] | null;
}

export interface Sample {
  batch: string;
  value: number;
}

function groupByBatch(xs: readonly Sample[]): number[][] {
  const m = new Map<string, number[]>();
  for (const x of xs) {
    const g = m.get(x.batch);
    if (g) g.push(x.value);
    else m.set(x.batch, [x.value]);
  }
  return [...m.values()];
}

const RESAMPLES = 2000;

/** Below this, resampling gives an interval that looks far more certain than it is. */
export const MIN_BATCHES = 5;

/** Runs in a batch share a moment and a host, so whole batches are resampled. */
export function bootstrapCi(xs: readonly Sample[], stat: (v: number[]) => number | null, seed: string, resamples = RESAMPLES): [number, number] | null {
  const groups = groupByBatch(xs);
  if (groups.length < MIN_BATCHES) return null;
  const r = rng(seed);
  const out: number[] = [];
  for (let i = 0; i < resamples; i++) {
    const v: number[] = [];
    for (let j = 0; j < groups.length; j++) for (const x of groups[Math.floor(r() * groups.length)] as number[]) v.push(x);
    const s = stat(v);
    if (s !== null) out.push(s);
  }
  return [percentile(out, 0.025) as number, percentile(out, 0.975) as number];
}

export function summarize(xs: readonly Sample[], seed: string): Summary {
  const v = xs.map((x) => x.value);
  return {
    n: v.length,
    min: percentile(v, 0),
    p50: percentile(v, 0.5),
    p95: percentile(v, 0.95),
    p99: v.length >= MIN_P99_SAMPLES ? percentile(v, 0.99) : null,
    max: percentile(v, 1),
    p50_ci95: bootstrapCi(xs, (a) => percentile(a, 0.5), `${seed}/p50`),
    p95_ci95: bootstrapCi(xs, (a) => percentile(a, 0.95), `${seed}/p95`),
  };
}

/** Wilson score interval for a success rate. */
export function wilson(ok: number, n: number, z = 1.959964): [number, number] | null {
  if (n === 0) return null;
  const p = ok / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const h = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - h) / d), Math.min(1, (c + h) / d)];
}

export interface Comparison {
  a: number | null;
  b: number | null;
  /** b minus a, with a 95% interval. */
  diff: number | null;
  ci95: [number, number] | null;
  verdict: 'a_lower' | 'b_lower' | 'tie' | 'not_enough_data';
}

/** Bootstraps the difference of medians. An interval that includes zero is a tie. */
export function compareMedians(a: readonly Sample[], b: readonly Sample[], seed: string): Comparison {
  const med = (v: number[]): number | null => percentile(v, 0.5);
  const ma = med(a.map((x) => x.value));
  const mb = med(b.map((x) => x.value));
  const ga = groupByBatch(a);
  const gb = groupByBatch(b);
  if (ma === null || mb === null || ga.length < MIN_BATCHES || gb.length < MIN_BATCHES) return { a: ma, b: mb, diff: ma !== null && mb !== null ? mb - ma : null, ci95: null, verdict: 'not_enough_data' };
  const r = rng(seed);
  const pick = (g: number[][]): number[] => g.flatMap(() => g[Math.floor(r() * g.length)] as number[]);
  const d: number[] = [];
  for (let i = 0; i < RESAMPLES; i++) d.push((med(pick(gb)) as number) - (med(pick(ga)) as number));
  const ci: [number, number] = [percentile(d, 0.025) as number, percentile(d, 0.975) as number];
  return { a: ma, b: mb, diff: mb - ma, ci95: ci, verdict: ci[0] > 0 ? 'a_lower' : ci[1] < 0 ? 'b_lower' : 'tie' };
}
