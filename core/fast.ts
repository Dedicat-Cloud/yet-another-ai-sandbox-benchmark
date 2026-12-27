import type { CaseConfig } from '../suites/types.ts';
import type { BenchConfig } from './config.ts';

export const FAST_MINUTES = 15;
/** Longest wait of each kind in fast mode. */
const CAPS: Record<string, number> = { pause_s: 30, state_check_s: 10 };

/** One YABS run takes about 8 minutes, over half the time there is. */
const TOO_SLOW = new Set(['yabs']);

/**
 * Turns any config into a quick pass. The checks stay the same; only waits and sample sizes shrink.
 * Cases that become identical, such as a 1-hour and a 24-hour pause, are merged.
 */
export function fastConfig(cfg: BenchConfig, providerCount: number): BenchConfig {
  const suites = cfg.suites.filter((s) => !TOO_SLOW.has(s.suite)).map((s) => {
    const seen = new Set<string>();
    const cases: CaseConfig[] = [];
    for (const c of s.cases) {
      const options: Record<string, unknown> = { ...c.options };
      for (const [k, cap] of Object.entries(CAPS)) {
        if (typeof options[k] === 'number') options[k] = Math.min(options[k], cap);
      }
      if ('trace' in options) options['think'] = false;
      const burst = Math.min(c.burst, 10);
      const key = JSON.stringify([options, burst]);
      if (seen.has(key)) continue;
      seen.add(key);
      cases.push({ ...c, id: `${c.id}_fast`, batches: Math.min(c.batches, 2), per_batch: 1, burst, options });
    }
    return { ...s, cases };
  });
  // One sandbox per provider at a time, all providers side by side.
  return { ...cfg, name: `${cfg.name}-fast`, suites, concurrency: Math.max(cfg.concurrency, providerCount) };
}
