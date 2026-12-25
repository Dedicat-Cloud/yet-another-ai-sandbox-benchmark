import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BenchConfig } from '../core/config.ts';
import { latestPriceBook } from '../core/cost.ts';
import { Redactor } from '../core/redact.ts';
import { run, type RunOptions, type RunSummary } from '../core/runner.ts';
import type { SandboxProvider } from '../core/types.ts';
import { FakeProvider, type FakeOptions } from '../providers/fake/index.ts';
import { SUITES } from '../suites/index.ts';
import type { CaseConfig } from '../suites/types.ts';

export const ROOT = join(import.meta.dirname, '..');
export const prices = latestPriceBook(join(ROOT, 'pricing'));
export const tmp = (): string => mkdtempSync(join(tmpdir(), 'yaasb-test-'));

export const RUN = '261225000000abcd';
export const caseOf = (c: Partial<CaseConfig> & { id: string }): CaseConfig => ({ batches: 1, per_batch: 1, burst: 1, options: {}, ...c });
export const cfg = (suites: BenchConfig['suites'], over: Partial<BenchConfig> = {}): BenchConfig => ({
  name: 'test', providers: ['fake'], size: { vcpus: 2, memGiB: 4, diskGiB: 10 }, concurrency: 1, create_timeout_s: 1, void_if_loop_delay_p99_ms: 60_000,
  budget: { run_usd: 1000, provider_usd: 1000, day_usd: 1000 }, suites, ...over,
});
export const quickStartup = (over: Partial<CaseConfig> = {}): BenchConfig['suites'] => [{ suite: 'startup', cases: [caseOf({ id: 'single', options: { alive_check_s: 0, measure_size: false }, ...over })] }];

export interface Bench {
  dir: string;
  fake: FakeProvider;
  logs: string[];
  run: (config: BenchConfig, over?: Partial<RunOptions>) => Promise<RunSummary>;
}

export function bench(opts: Omit<FakeOptions, 'stateDir'> = {}, dir = tmp()): Bench {
  const fake = new FakeProvider({ stateDir: join(dir, 'fake'), ...opts });
  const logs: string[] = [];
  return {
    dir, fake, logs,
    run: (config, over = {}) =>
      run({
        runId: RUN, resultsDir: dir, cacheDir: join(dir, 'cache'), cfg: config, budget: config.budget, providers: new Map<string, SandboxProvider>([['fake', fake]]), suites: SUITES,
        classOf: () => 'control', prices, redactor: new Redactor([]), simulated: true, mode: 'normal', maxMinutes: null, harness: 'test', controllerRegion: null, log: (m) => logs.push(m), ...over,
      }),
  };
}
