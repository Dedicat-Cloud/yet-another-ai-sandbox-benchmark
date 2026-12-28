import { connect } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, freemem, loadavg } from 'node:os';
import { join } from 'node:path';
import type { AttemptContext, CaseConfig, Draft, Suite } from '../suites/types.ts';
import { Budget } from './budget.ts';
import { now, sleep } from './clock.ts';
import type { BenchConfig } from './config.ts';
import type { PriceBook } from './cost.ts';
import { worstCase } from './cost.ts';
import { BudgetError, classify } from './errors.ts';
import { Ledger } from './ledger.ts';
import { findLeftovers, reap } from './reaper.ts';
import { loadRecords, Recorder } from './records.ts';
import type { Redactor } from './redact.ts';
import { rng, shuffle } from './rng.ts';
import { Session, type RunDeps } from './session.ts';
import type { BenchRecord, Capabilities, ProviderClass, SandboxProvider } from './types.ts';

export interface Unit {
  provider: string;
  suite: string;
  case: CaseConfig;
  batch: number;
  /** One key per sandbox. A burst has several. */
  keys: string[];
  firstAttempt: number;
}

/**
 * Block-randomized order: every block holds every provider, shuffled. The seed is the run ID, so the
 * order can be reproduced and `resume` rebuilds the same plan.
 */
export function plan(cfg: BenchConfig, providers: string[], runId: string): Unit[] {
  const blocks = Math.max(0, ...cfg.suites.flatMap((s) => s.cases.map((c) => c.batches)));
  const r = rng(runId);
  const out: Unit[] = [];
  for (let b = 0; b < blocks; b++) {
    const block: Unit[] = [];
    for (const s of cfg.suites) {
      for (const c of s.cases) {
        if (b >= c.batches) continue;
        for (const p of providers) {
          for (let i = 0; i < c.per_batch; i++) {
            const first = b * c.per_batch * c.burst + i * c.burst + 1;
            block.push({
              provider: p, suite: s.suite, case: c, batch: b, firstAttempt: first,
              keys: Array.from({ length: c.burst }, (_, k) => `${p}/${s.suite}/${c.id}/b${b}/${first + k}`),
            });
          }
        }
      }
    }
    out.push(...shuffle(block, r));
  }
  return out;
}

export interface EstimateRow {
  provider: string;
  suite: string;
  case: string;
  attempts: number;
  sandboxSeconds: number;
  typicalUsd: number | null;
  worstUsd: number | null;
}

export function estimate(cfg: BenchConfig, units: Unit[], suites: ReadonlyMap<string, Suite>, providers: ReadonlyMap<string, SandboxProvider>, prices: PriceBook): EstimateRow[] {
  const rows = new Map<string, EstimateRow>();
  for (const u of units) {
    const suite = mustGet(suites, u.suite, 'suite');
    const p = mustGet(providers, u.provider, 'provider');
    const sec = suite.seconds(u.case);
    const price = prices.providers[u.provider];
    const size = p.resolveSize(cfg.size);
    const k = `${u.provider}/${u.suite}/${u.case.id}`;
    const row = rows.get(k) ?? { provider: u.provider, suite: u.suite, case: u.case.id, attempts: 0, sandboxSeconds: 0, typicalUsd: price ? 0 : null, worstUsd: price ? 0 : null };
    row.attempts += u.keys.length;
    row.sandboxSeconds += sec.typical * u.keys.length;
    if (price && row.typicalUsd !== null && row.worstUsd !== null) {
      row.typicalUsd += worstCase(price, size, sec.typical) * u.keys.length;
      row.worstUsd += worstCase(price, size, sec.max) * u.keys.length;
    }
    rows.set(k, row);
  }
  return [...rows.values()];
}

export function mustGet<V>(m: ReadonlyMap<string, V>, k: string, what: string): V {
  const v = m.get(k);
  if (v === undefined) throw new Error(`Unknown ${what}: ${k}`);
  return v;
}

export interface RunOptions {
  runId: string;
  resultsDir: string;
  cacheDir: string;
  cfg: BenchConfig;
  budget: BenchConfig['budget'];
  providers: ReadonlyMap<string, SandboxProvider>;
  suites: ReadonlyMap<string, Suite>;
  classOf: (id: string) => ProviderClass;
  prices: PriceBook;
  redactor: Redactor;
  simulated: boolean;
  harness: string;
  controllerRegion: string | null;
  log: (m: string) => void;
  mode: 'fast' | 'normal';
  /** Stop starting new work after this long. Finished work is kept, and `resume` can continue. */
  maxMinutes: number | null;
  /** Set by the CLI on SIGINT or SIGTERM. */
  signal?: AbortSignal;
}

export interface RunSummary {
  runId: string;
  completed: number;
  skippedAsDone: number;
  stopped: string | null;
  leftovers: number;
  spentUsd: number;
}

export const runDir = (resultsDir: string, runId: string): string => join(resultsDir, runId);
export const rawPath = (resultsDir: string, runId: string): string => join(runDir(resultsDir, runId), 'raw.jsonl');
export const ledgerPath = (resultsDir: string): string => join(resultsDir, 'ledger.jsonl');
export const spendPath = (resultsDir: string): string => join(resultsDir, 'spend.jsonl');

export interface Manifest {
  run_id: string;
  simulated: boolean;
  mode: 'fast' | 'normal';
  created_at: string;
  config: BenchConfig;
  providers: string[];
  harness: string;
  node: string;
  price_file: string;
  retry_policies: Record<string, string>;
  finished_at: string | null;
  stopped: string | null;
  leftovers: number | null;
}

export function readManifest(resultsDir: string, runId: string): Manifest {
  return JSON.parse(readFileSync(join(runDir(resultsDir, runId), 'manifest.json'), 'utf8')) as Manifest;
}
function writeManifest(resultsDir: string, m: Manifest): void {
  mkdirSync(runDir(resultsDir, m.run_id), { recursive: true });
  writeFileSync(join(runDir(resultsDir, m.run_id), 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
}

function tcpRtt(host: string): Promise<number | null> {
  return new Promise((resolve) => {
    const t0 = now();
    const s = connect({ host, port: 443, timeout: 5_000 });
    const done = (v: number | null): void => {
      s.destroy();
      resolve(v);
    };
    s.once('connect', () => done(now() - t0));
    s.once('error', () => done(null));
    s.once('timeout', () => done(null));
  });
}

export async function run(o: RunOptions): Promise<RunSummary> {
  const ledger = new Ledger(ledgerPath(o.resultsDir));
  const budget = new Budget(spendPath(o.resultsDir), { runUsd: o.budget.run_usd, providerUsd: o.budget.provider_usd, dayUsd: o.budget.day_usd }, o.runId, o.simulated);
  const recorder = new Recorder(rawPath(o.resultsDir, o.runId), o.redactor);
  const log = (m: string): void => o.log(o.redactor.text(m));
  const deps: RunDeps = { runId: o.runId, ledger, budget, prices: o.prices, log };
  const ids = [...o.providers.keys()];

  // Leftovers from an earlier crash come first, before we spend anything new.
  await reap(ledger, o.providers, { dryRun: false, log });

  const manifest: Manifest = {
    run_id: o.runId, simulated: o.simulated, mode: o.mode, created_at: new Date().toISOString(), config: o.cfg, providers: ids, harness: o.harness, node: process.version,
    price_file: o.prices.file, retry_policies: Object.fromEntries([...o.providers].map(([k, p]) => [k, p.retryPolicy])), finished_at: null, stopped: null, leftovers: null,
  };
  writeManifest(o.resultsDir, manifest);

  const done = new Set(loadRecords(recorder.path).map((r) => r.record.attempt_key));
  const units = plan(o.cfg, ids, o.runId);
  const todo = units.filter((u) => !u.keys.every((k) => done.has(k)));
  const caps = new Map<string, Capabilities>();
  for (const [id, p] of o.providers) caps.set(id, await p.capabilities());

  const open = new Set<Session>();
  const rtt = new Map<string, Promise<number | null>>();
  let stopped: string | null = null;
  let completed = 0;
  let timedOut = false;

  const runUnit = async (u: Unit): Promise<void> => {
    const provider = mustGet(o.providers, u.provider, 'provider');
    const suite = mustGet(o.suites, u.suite, 'suite');
    const host = provider.apiHost;
    const rk = `${u.provider}/b${u.batch}`;
    if (!rtt.has(rk)) rtt.set(rk, host ? tcpRtt(host) : Promise.resolve(null));

    const loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
    const cpu0 = process.cpuUsage();
    const w0 = now();
    const results = await Promise.all(
      u.keys.map(async (key, i) => {
        const draft: Draft = { timings: {}, metrics: {}, verification: {}, trace: null };
        const sessions: Session[] = [];
        const started = new Date().toISOString();
        const ctx: AttemptContext = {
          provider, caps: mustGet(caps, u.provider, 'provider'), case: u.case, simulated: o.simulated, draft, cacheDir: o.cacheDir, log,
          open: async (opts, from) => {
            if (o.signal?.aborted) throw new BudgetError('Run was interrupted');
            const s = new Session(deps, provider, { size: o.cfg.size, image: null, createTimeoutMs: o.cfg.create_timeout_s * 1000, ...opts });
            sessions.push(s);
            open.add(s);
            await s.open(from);
            return s;
          },
        };
        let failure: unknown = null;
        try {
          await suite.run(ctx);
        } catch (e) {
          failure = e ?? new Error('unknown');
        } finally {
          for (const s of sessions) {
            await s.close();
            open.delete(s);
          }
        }
        return { key, attempt: u.firstAttempt + i, draft, sessions, started, failure };
      }),
    );
    loop.disable();
    const wall = now() - w0;
    const cpu = process.cpuUsage(cpu0);
    const p99 = Number.isFinite(loop.percentile(99)) ? loop.percentile(99) / 1e6 : 0;
    const controller = {
      loop_delay_p99_ms: p99, cpu_cores_used: (cpu.user + cpu.system) / 1000 / wall, rss_mib: process.memoryUsage.rss() / 2 ** 20, free_mem_mib: freemem() / 2 ** 20,
      load1: loadavg()[0] ?? null, cores: cpus().length, sockets: process.getActiveResourcesInfo().filter((x) => x.includes('TCPSocket') || x.includes('TLS')).length,
    };
    const voided = p99 > o.cfg.void_if_loop_delay_p99_ms ? `controller saturated: event-loop delay p99 ${p99.toFixed(0)} ms` : null;

    // A budget stop or an interrupt is not a result. Nothing is stored, so `resume` can try again.
    const stop = results.find((r) => r.failure instanceof BudgetError);
    if (stop) {
      stopped ??= (stop.failure as Error).message;
      return;
    }
    if (o.signal?.aborted) return;

    const rttMs = await (rtt.get(rk) as Promise<number | null>);
    const rows = results.map((r): BenchRecord => {
      const s = r.sessions[0];
      const c = r.failure === null ? { status: 'ok' as const, error: null } : classify(r.failure);
      if (r.failure !== null && c.status === 'ok') throw new Error('unreachable');
      const usage = s ? s.usage() : null;
      const costs = r.sessions.map((x) => x.cost());
      const known = costs.length > 0 && costs.every((x) => x !== null);
      return {
        schema: 1, simulated: o.simulated, run_id: o.runId, batch_id: `b${u.batch}`, attempt: r.attempt, attempt_key: r.key, provider: u.provider, provider_class: o.classOf(u.provider),
        suite: u.suite, case: u.case.id, status: c.status, error: c.error, void: voided, started_at: r.started,
        size: { requested: o.cfg.size, documented: s?.handle?.documentedSize ?? null, measured: s?.measured ?? null },
        region: { provider: s?.handle?.region ?? null, controller: o.controllerRegion, rtt_ms: rttMs },
        versions: { harness: o.harness, sdk: provider.sdkVersion, image: s?.handle?.image ?? s?.spec.image ?? null, trace: r.draft.trace },
        timings_ms: { ...s?.timings, ...r.draft.timings },
        metrics: { ...r.draft.metrics, sandboxes: r.sessions.length, http_requests: sum(r.sessions.map((x) => x.net.requests)), suspected_sdk_retries: sum(r.sessions.map((x) => x.net.suspectedRetries)), unit_wall_ms: wall, unit_size: u.keys.length, cost_gaps: [...new Set(costs.flatMap((x) => x?.gaps ?? []))], controller },
        verification: r.draft.verification,
        usage,
        cost_usd: {
          estimated: known ? sum(costs.map((x) => x?.usd ?? 0)) : null,
          basis: known ? (costs.some((x) => x?.basis === 'upper_bound') ? 'upper_bound' : 'measured') : null,
          billed: null, price_file: o.prices.file,
        },
      };
    });
    recorder.append(rows);
    completed += rows.length;
    for (const r of rows) log(`${r.status.padEnd(13)} ${r.attempt_key}${r.error ? `  ${r.error.message.slice(0, 160)}` : ''}${r.void ? `  VOID: ${r.void}` : ''}`);
  };

  // Blocks run one after another so that providers stay interleaved in time. A provider never has two
  // units in flight, so its attempts do not compete with each other.
  const busy = new Set<string>();
  const t0 = now();
  const blocks = new Map<number, Unit[]>();
  for (const u of todo) blocks.set(u.batch, [...(blocks.get(u.batch) ?? []), u]);
  for (const block of blocks.values()) {
    const queue = [...block];
    const next = (): Unit | undefined => {
      const i = queue.findIndex((u) => !busy.has(u.provider));
      return i < 0 ? undefined : queue.splice(i, 1)[0];
    };
    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        if (stopped || o.signal?.aborted) return;
        const u = next();
        if (!u) {
          await sleep(20);
          continue;
        }
        const need = mustGet(o.suites, u.suite, 'suite').seconds(u.case).typical * 1000;
        if (o.maxMinutes !== null && now() - t0 + need > o.maxMinutes * 60_000) {
          timedOut = true;
          continue;
        }
        busy.add(u.provider);
        try {
          await runUnit(u);
        } finally {
          busy.delete(u.provider);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(o.cfg.concurrency, block.length) }, worker));
  }

  if (timedOut) stopped ??= `${o.maxMinutes}-minute limit: some attempts were not started`;
  if (o.signal?.aborted) stopped ??= 'interrupted';
  await Promise.all([...open].map((s) => s.close()));
  const r = await reap(ledger, o.providers, { dryRun: false, runId: o.runId, log });
  for (const e of r.errors) log(`cleanup error: ${e.provider}: ${e.message}`);
  for (const u of r.unverifiable) log(`WARNING: ${u.provider} cannot list sandboxes, so ${u.name} (its create never answered) could not be checked. Its auto-stop is the only backstop`);
  const left = await findLeftovers(o.providers.values(), o.runId);
  for (const l of left) log(`LEFTOVER: ${l.provider} ${l.kind} ${l.id} (${l.name}) still exists`);
  writeManifest(o.resultsDir, { ...manifest, finished_at: new Date().toISOString(), stopped, leftovers: left.length });
  return { runId: o.runId, completed, skippedAsDone: units.length - todo.length, stopped, leftovers: left.length, spentUsd: budget.runTotal() };
}

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
