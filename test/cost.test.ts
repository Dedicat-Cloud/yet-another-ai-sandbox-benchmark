import { describe, expect, it } from 'vitest';
import { costOf, worstCase, type Price } from '../core/cost.ts';
import type { Usage } from '../core/types.ts';
import { prices } from './helpers.ts';

const base: Price = {
  model: 'resource', rates: { vcpu_hour: 3600, gib_hour: 0, disk_gib_hour: 0 }, cpu_basis: 'allocated', increment_s: 1, minimum_s: 0, per_creation_usd: 0,
  paused: { compute: false, disk: true }, disk_included_gib: 0, snapshot_gib_month: null, egress_gib: 0, plan: { name: 'x', usd_month: 0 }, unverified: [], sources: ['x'],
};
const use = (ms: number, over: Partial<Usage> = {}): Usage => ({ segments: [{ state: 'running', ms }], size: { vcpus: 1, memGiB: 1, diskGiB: 1 }, cpuActiveMs: null, creations: 1, egressGiB: 0, ...over });

describe('cost', () => {
  it('rounds up to the increment', () => {
    expect(costOf(base, use(1001)).usd).toBeCloseTo(2);
    expect(costOf(base, use(1000)).usd).toBeCloseTo(1);
    expect(costOf({ ...base, increment_s: 60 }, use(61_000)).usd).toBeCloseTo(120);
  });
  it('applies a minimum charge to each start', () => {
    const p = { ...base, minimum_s: 60 };
    expect(costOf(p, use(5_000)).usd).toBeCloseTo(60);
    expect(costOf(p, { ...use(0), segments: [{ state: 'running', ms: 5000 }, { state: 'paused', ms: 1e6 }, { state: 'running', ms: 5000 }] }).usd).toBeCloseTo(120);
  });
  it('bills active CPU when it is known, and says so when it is not', () => {
    const p: Price = { ...base, cpu_basis: 'active' };
    expect(costOf(p, use(100_000, { cpuActiveMs: 7_000 }))).toMatchObject({ usd: 7, basis: 'measured' });
    expect(costOf(p, use(100_000))).toMatchObject({ usd: 100, basis: 'upper_bound' });
  });
  it('does not bill compute while paused, but does bill disk where the vendor does', () => {
    const p: Price = { ...base, rates: { vcpu_hour: 3600, gib_hour: 0, disk_gib_hour: 3600 } };
    const u = { ...use(0), segments: [{ state: 'running' as const, ms: 1000 }, { state: 'paused' as const, ms: 9000 }] };
    expect(costOf(p, u).usd).toBeCloseTo(1 + 10);
    expect(costOf({ ...p, paused: { compute: false, disk: false } }, u).usd).toBeCloseTo(1 + 1);
  });
  it('names charges it cannot price instead of calling them zero', () => {
    expect(costOf({ ...base, rates: { vcpu_hour: 0, gib_hour: 0, disk_gib_hour: null } }, use(1000)).gaps).toContain('disk rate not published');
    expect(costOf(base, use(1000, { egressGiB: null })).gaps).toContain('egress not measured');
  });
  it('matches hand arithmetic on real price entries', () => {
    const hour = { segments: [{ state: 'running' as const, ms: 3_600_000 }], cpuActiveMs: null, creations: 1, egressGiB: 0 };
    const at = (id: string, vcpus: number, memGiB: number, diskGiB: number): number => costOf(prices.providers[id] as Price, { ...hour, size: { vcpus, memGiB, diskGiB } }).usd;
    expect(at('e2b', 2, 4, 10)).toBeCloseTo(2 * 0.0504 + 4 * 0.0162, 6);
    expect(at('daytona', 2, 4, 10)).toBeCloseTo(0.1656 + 5 * 0.000108, 6);
    expect(at('boat', 2, 4, 51)).toBeCloseTo(0.018, 6);
    expect(at('modal', 2, 4, 10)).toBeCloseTo(0.141912 + 4 * 0.024012, 6);
  });
  it('has a source and a worst case for every price entry', () => {
    for (const [id, p] of Object.entries(prices.providers)) {
      expect(worstCase(p, { vcpus: 2, memGiB: 4, diskGiB: 10 }, 600), id).toBeGreaterThan(0);
      if (id !== 'fake') expect(p.sources.every((s) => s.startsWith('https://')), id).toBe(true);
    }
  });
});
