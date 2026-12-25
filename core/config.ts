import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { CaseConfig } from '../suites/types.ts';
import type { ProviderClass, Size } from './types.ts';

export interface BenchConfig {
  name: string;
  providers: string[];
  size: Size;
  concurrency: number;
  create_timeout_s: number;
  void_if_loop_delay_p99_ms: number;
  budget: { run_usd: number; provider_usd: number; day_usd: number };
  suites: { suite: string; cases: CaseConfig[] }[];
}

function fail(path: string, msg: string): never {
  throw new Error(`${path}: ${msg}`);
}

const posInt = (path: string, name: string, v: unknown, dflt: number): number => {
  const x = v ?? dflt;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1) fail(path, `${name} must be a whole number >= 1`);
  return x;
};

export function loadConfig(path: string): BenchConfig {
  const r = parse(readFileSync(path, 'utf8')) as Partial<BenchConfig> | null;
  if (!r?.name || !Array.isArray(r.suites) || !r.size || !r.budget) fail(path, 'needs name, size, budget and suites');
  const ids = new Set<string>();
  const suites = r.suites.map((s) => ({
    suite: s.suite,
    cases: s.cases.map((c: Partial<CaseConfig>) => {
      if (!c.id || !/^[a-z0-9_]+$/.test(c.id)) fail(path, `case id ${JSON.stringify(c.id)} must be lowercase letters, digits and _`);
      const key = `${s.suite}/${c.id}`;
      if (ids.has(key)) fail(path, `duplicate case ${key}`);
      ids.add(key);
      return {
        id: c.id,
        batches: posInt(path, `${key}.batches`, c.batches, 1),
        per_batch: posInt(path, `${key}.per_batch`, c.per_batch, 1),
        burst: posInt(path, `${key}.burst`, c.burst, 1),
        options: c.options ?? {},
      };
    }),
  }));
  return {
    name: r.name,
    providers: r.providers ?? [],
    size: r.size,
    concurrency: posInt(path, 'concurrency', r.concurrency, 1),
    create_timeout_s: posInt(path, 'create_timeout_s', r.create_timeout_s, 120),
    void_if_loop_delay_p99_ms: posInt(path, 'void_if_loop_delay_p99_ms', r.void_if_loop_delay_p99_ms, 200),
    budget: r.budget,
    suites,
  };
}

export interface ProviderInfo {
  id: string;
  name: string;
  priority: number;
  classes: string[];
  adapter: string;
  adapter_status: string;
  env_vars: string[];
  terms: { flag: string; cleared: boolean; see: string };
}

export function loadProviderList(path: string): ProviderInfo[] {
  return (parse(readFileSync(path, 'utf8')) as { providers: ProviderInfo[] }).providers;
}

export function classOf(list: ProviderInfo[], id: string): ProviderClass {
  if (id === 'fake' || id === 'reference') return 'control';
  const c = list.find((p) => p.id === id)?.classes[0];
  return c === 'fast_start' || c === 'persistent_computer' ? c : 'other';
}
