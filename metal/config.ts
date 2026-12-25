import type { BenchConfig } from '../core/config.ts';
import type { Size } from '../core/types.ts';
import type { CaseConfig } from '../suites/types.ts';

export const TRACES = { node: 'node-rate-limiter', python: 'python-postgres-transfers' } as const;

/** 1, 2, 4, 8 and so on, ending exactly at the most that fits. */
export function densities(max: number): number[] {
  const out: number[] = [];
  for (let n = 1; n < max; n *= 2) out.push(n);
  return max >= 1 ? [...out, max] : [];
}

/** The same suites as the hosted runs, plus the agent tasks at rising density. */
export function metalConfig(o: { size: Size; max: number; fast: boolean }): BenchConfig {
  const c = (id: string, batches: number, burst: number, options: CaseConfig['options']): CaseConfig => ({ id, batches, per_batch: 1, burst, options });
  const alive = o.fast ? 10 : 60;
  const steps = o.fast ? [...new Set([1, Math.max(1, Math.floor(o.max / 2)), o.max])] : densities(o.max);
  const burst = Math.min(o.max, o.fast ? 10 : 100);
  return {
    name: o.fast ? 'metal-fast' : 'metal', providers: ['firecracker'], size: o.size, concurrency: 1, create_timeout_s: 120,
    // The harness shares the machine with the VMs, so its event loop slows down at high density.
    void_if_loop_delay_p99_ms: 5_000,
    budget: { run_usd: 1e9, provider_usd: 1e9, day_usd: 1e9 },
    suites: [
      { suite: 'startup', cases: [c('single_stock', o.fast ? 2 : 100, 1, { alive_check_s: alive }), ...(burst > 1 ? [c(`burst_${burst}_stock`, o.fast ? 1 : 10, burst, { alive_check_s: alive, measure_size: false })] : [])] },
      { suite: 'pause_resume', cases: [c(o.fast ? 'light_30s' : 'light_5m', o.fast ? 2 : 10, 1, { pause_s: o.fast ? 30 : 300, mem_mb: 64 }), ...(o.fast ? [] : [c('heavy_5m', 10, 1, { pause_s: 300, mem_mb: 2048 })])] },
      { suite: 'agent_task', cases: Object.entries(TRACES).flatMap(([k, trace]) => steps.map((n) => c(`${k}_x${n}`, o.fast ? 1 : n === 1 ? 30 : 5, n, { trace, think: false }))) },
    ],
  };
}
