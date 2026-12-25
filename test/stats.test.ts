import { describe, expect, it } from 'vitest';
import { rng } from '../core/rng.ts';
import { bootstrapCi, compareMedians, percentile, summarize, wilson, type Sample } from '../stats/stats.ts';

const lognormal = (r: () => number): number => 100 * Math.exp(0.5 * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()));
const samples = (n: number, batches: number, seed: string, f = lognormal): Sample[] => {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => ({ batch: `b${i % batches}`, value: f(r) }));
};

describe('percentiles', () => {
  it('matches hand-worked values', () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([4, 1, 3, 2], 0.95)).toBeCloseTo(3.85);
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.99)).toBe(7);
  });
  it('recovers a known lognormal distribution', () => {
    const s = summarize(samples(20_000, 40, 'x'), 's');
    expect(s.p50).toBeGreaterThan(98);
    expect(s.p50).toBeLessThan(102);
    // exp(0.5 * 1.6449) = 2.2760 and exp(0.5 * 2.3263) = 3.2000
    expect(Math.abs((s.p95 as number) - 227.6)).toBeLessThan(6);
    expect(Math.abs((s.p99 as number) - 320.0)).toBeLessThan(14);
  });
  it('leaves p99 blank below 500 samples', () => {
    expect(summarize(samples(499, 10, 'x'), 's').p99).toBeNull();
    expect(summarize(samples(500, 10, 'x'), 's').p99).not.toBeNull();
  });
});

describe('intervals', () => {
  it('covers the true median about 95% of the time', () => {
    let hit = 0;
    for (let i = 0; i < 200; i++) {
      const ci = bootstrapCi(samples(200, 40, `t${i}`), (v) => percentile(v, 0.5), `c${i}`, 300) as [number, number];
      if (ci[0] <= 100 && 100 <= ci[1]) hit++;
    }
    expect(hit / 200).toBeGreaterThan(0.89);
  });
  it('gets wider when attempts in a batch move together', () => {
    const r = rng('corr');
    const shift = Array.from({ length: 10 }, () => 50 * r());
    const together = Array.from({ length: 500 }, (_, i) => ({ batch: `b${i % 10}`, value: 100 + (shift[i % 10] as number) + r() }));
    const alone = together.map((s, i) => ({ batch: `b${i}`, value: s.value }));
    const w = (x: Sample[]): number => {
      const c = bootstrapCi(x, (v) => percentile(v, 0.5), 'w', 500) as [number, number];
      return c[1] - c[0];
    };
    expect(w(together)).toBeGreaterThan(2 * w(alone));
  });
  it('gives no interval from fewer than 5 batches', () => {
    expect(bootstrapCi(samples(100, 4, 'x'), (v) => percentile(v, 0.5), 's')).toBeNull();
  });
  it('matches published Wilson values', () => {
    const w = wilson(8, 10) as [number, number];
    expect(w[0]).toBeCloseTo(0.4902, 3);
    expect(w[1]).toBeCloseTo(0.9433, 3);
    expect(wilson(0, 0)).toBeNull();
    expect((wilson(30, 30) as [number, number])[0]).toBeCloseTo(0.8865, 3);
  });
});

describe('comparison', () => {
  it('calls the same distribution a tie and a real shift a difference', () => {
    expect(compareMedians(samples(300, 20, 'a'), samples(300, 20, 'b'), 's').verdict).toBe('tie');
    expect(compareMedians(samples(300, 20, 'a'), samples(300, 20, 'b', (r) => 2 * lognormal(r)), 's').verdict).toBe('a_lower');
    expect(compareMedians(samples(3, 1, 'a'), samples(3, 1, 'b'), 's').verdict).toBe('not_enough_data');
  });
});
