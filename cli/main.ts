#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Budget } from '../core/budget.ts';
import { classOf, loadConfig, loadProviderList, type BenchConfig, type ProviderInfo } from '../core/config.ts';
import { conform } from '../core/conform.ts';
import { latestPriceBook, loadPriceBook, MAX_PRICE_AGE_DAYS, priceAgeDays, worstCase, type PriceBook } from '../core/cost.ts';
import { classify } from '../core/errors.ts';
import { FAST_MINUTES, fastConfig } from '../core/fast.ts';
import { Ledger } from '../core/ledger.ts';
import { lock } from '../core/lock.ts';
import { reap } from '../core/reaper.ts';
import { loadRecords } from '../core/records.ts';
import { Redactor } from '../core/redact.ts';
import { estimate, ledgerPath, mustGet, plan, rawPath, readManifest, run, runDir, spendPath, type EstimateRow } from '../core/runner.ts';
import { isRunId, type Capabilities, type SandboxProvider } from '../core/types.ts';
import { ADAPTER_IDS, loadProvider } from '../providers/registry.ts';
import { buildReport, compareRuns, parseMetric, selectTiming, toCsv, toMarkdown } from '../report/report.ts';
import { SUITES } from '../suites/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const HELP = `Yet Another AI Sandbox Benchmark

  bench providers                      list adapters, features and missing keys
  bench doctor <provider>              check keys and sign-in; creates nothing
  bench conform <provider> --live      run the adapter conformance test
  bench plan --config quick            show attempts, time and estimated cost
  bench run --config quick --providers e2b --live --budget 5
  bench run --config quick --simulate  full run against the simulator; free
  bench resume <run_id> [--live]       continue without repeating finished attempts
  bench reap [--dry-run]               delete leftover benchmark resources
  bench report <run_id>                write JSON, CSV and Markdown
  bench explain <metric> [--run <id>]  list the raw records behind a number
  bench compare <run_a> <run_b>        show changes with uncertainty

Options
  --fast                 quick pass in about ${FAST_MINUTES} minutes: waits cut to seconds, small samples
  --max-minutes <n>      stop starting new work after n minutes (${FAST_MINUTES} with --fast)
  --providers a,b        providers to run
  --live                 allow real, paid provider calls
  --budget <usd>         most this run may spend; required with --live
  --provider-budget, --day-budget <usd>   default to the config, and never above --budget for a run
  --accept-terms-risk a  run a provider whose terms the owner has not cleared
  --allow-stale-prices   use a price file older than ${MAX_PRICE_AGE_DAYS} days
  --region <name>        label for where this controller runs
  --results <dir>        default: results
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string' }, providers: { type: 'string' }, live: { type: 'boolean' }, simulate: { type: 'boolean' }, fast: { type: 'boolean' }, 'max-minutes': { type: 'string' },
    budget: { type: 'string' }, 'provider-budget': { type: 'string' }, 'day-budget': { type: 'string' }, 'accept-terms-risk': { type: 'string' }, 'allow-stale-prices': { type: 'boolean' },
    'dry-run': { type: 'boolean' }, run: { type: 'string' }, results: { type: 'string' }, region: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});

class UsageError extends Error {}
const say = (s = ''): void => void process.stdout.write(s + '\n');
const list = (s: string | undefined): string[] => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const num = (name: string, s: string | undefined): number | null => {
  if (s === undefined) return null;
  const v = Number(s);
  if (!Number.isFinite(v) || v < 0 || s.trim() === '') throw new UsageError(`--${name} must be a number >= 0`);
  return v;
};
const need = (v: string | undefined, what: string): string => {
  if (!v) throw new UsageError(`Missing ${what}`);
  return v;
};

const resultsDir = resolve(opt.results ?? join(ROOT, 'results'));
const cacheDir = join(ROOT, '.cache');
const infos = loadProviderList(join(ROOT, 'providers.yaml'));
const infoOf = (id: string): ProviderInfo | undefined => infos.find((p) => p.id === id);
const missingKeys = (p: SandboxProvider): string[] => p.envVars.filter((v) => !process.env[v]);
const redactor = Redactor.fromEnv(process.env, infos.flatMap((p) => p.env_vars));

function configPath(name: string): string {
  const p = existsSync(name) ? name : join(ROOT, 'configs', name.endsWith('.yaml') ? name : `${name}.yaml`);
  if (!existsSync(p)) throw new UsageError(`No config ${name}. Shipped: ${readdirSync(join(ROOT, 'configs')).join(', ')}`);
  return p;
}

function harnessVersion(): string {
  const git = (...a: string[]): string => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    return git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : '');
  } catch {
    return 'unknown';
  }
}

const newRunId = (): string => new Date().toISOString().slice(2, 19).replace(/\D/g, '') + randomBytes(2).toString('hex');

async function load(ids: string[]): Promise<Map<string, SandboxProvider>> {
  const m = new Map<string, SandboxProvider>();
  for (const id of ids) m.set(id, await loadProvider(id, cacheDir));
  return m;
}

/** Every rule that stands between this tool and real money. */
function guardLive(providers: ReadonlyMap<string, SandboxProvider>, prices: PriceBook): { simulated: boolean } {
  const ids = [...providers.keys()];
  const simulated = ids.every((i) => i === 'fake');
  if (simulated) return { simulated };
  if (ids.includes('fake')) throw new UsageError('Do not mix the simulator with real providers in one run');
  if (!opt.live) throw new UsageError('This would call real providers and cost money. Add --live and --budget <usd>, or use --simulate');
  if (opt.budget === undefined) throw new UsageError('--live needs --budget <usd>');
  const accepted = list(opt['accept-terms-risk']);
  for (const [id, p] of providers) {
    const miss = missingKeys(p);
    if (miss.length) throw new UsageError(`${id} needs ${miss.join(', ')} in the environment`);
    const t = infoOf(id)?.terms;
    if (!t?.cleared && !accepted.includes(id)) throw new UsageError(`Nobody has cleared ${id}'s terms (flag: ${t?.flag ?? 'unknown'}). Read docs/TERMS_REVIEW.md, then clear it in providers.yaml or add --accept-terms-risk ${id}`);
  }
  if (priceAgeDays(prices) > MAX_PRICE_AGE_DAYS && !opt['allow-stale-prices']) throw new UsageError(`${prices.file} is more than ${MAX_PRICE_AGE_DAYS} days old. Recheck prices or add --allow-stale-prices`);
  return { simulated };
}

const money = (v: number | null): string => (v === null ? 'unknown' : `$${v.toFixed(v < 1 ? 4 : 2)}`);

function printPlan(cfg: BenchConfig, rows: EstimateRow[]): { typical: number; worst: number } {
  say(`Config ${cfg.name}`);
  say(['provider', 'suite/case', 'attempts', 'sandbox time', 'expected', 'worst case'].join('\t'));
  for (const r of rows) say([r.provider, `${r.suite}/${r.case}`, r.attempts, `${Math.round(r.sandboxSeconds / 60)} min`, money(r.typicalUsd), money(r.worstUsd)].join('\t'));
  const typical = rows.reduce((a, r) => a + (r.typicalUsd ?? 0), 0);
  const worst = rows.reduce((a, r) => a + (r.worstUsd ?? 0), 0);
  const perProvider = new Map<string, number>();
  for (const r of rows) perProvider.set(r.provider, (perProvider.get(r.provider) ?? 0) + r.sandboxSeconds);
  const total = [...perProvider.values()].reduce((a, b) => a + b, 0);
  const wall = Math.max(...perProvider.values(), total / cfg.concurrency) / 60;
  say(`Expected ${money(typical)}, worst case ${money(worst)}, excluding plan fees and egress. About ${Math.ceil(wall)} minutes.`);
  return { typical, worst };
}

/** Shrinks the waits so that a simulated run finishes quickly. Every number is fake anyway. */
function forSimulator(cfg: BenchConfig): BenchConfig {
  return {
    ...cfg,
    suites: cfg.suites.map((s) => ({
      ...s,
      cases: s.cases.map((c) => {
        const o = { ...c.options };
        for (const k of ['pause_s', 'alive_check_s']) if (typeof o[k] === 'number') o[k] = Math.min(o[k], 1);
        if (typeof o['mem_mb'] === 'number') o['mem_mb'] = Math.min(o['mem_mb'], 64);
        if ('trace' in o) o['think'] = false;
        return { ...c, burst: Math.min(c.burst, 10), options: o };
      }),
    })),
  };
}

async function execute(o: { runId: string; cfg: BenchConfig; providers: Map<string, SandboxProvider>; prices: PriceBook; simulated: boolean; mode: 'fast' | 'normal'; maxMinutes: number | null }): Promise<void> {
  const unlock = lock(resultsDir);
  const abort = new AbortController();
  let signals = 0;
  const onSignal = (): void => {
    if (++signals > 2) process.exit(130);
    say('\nStopping. Cleaning up sandboxes; press Ctrl-C twice more to quit without waiting.');
    abort.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const run_usd = num('budget', opt.budget) ?? o.cfg.budget.run_usd;
    const budget = { run_usd, provider_usd: Math.min(run_usd, num('provider-budget', opt['provider-budget']) ?? o.cfg.budget.provider_usd), day_usd: num('day-budget', opt['day-budget']) ?? Math.max(o.cfg.budget.day_usd, run_usd) };
    say(`Run ${o.runId}${o.simulated ? ' (SIMULATED)' : ' (LIVE)'}${o.mode === 'fast' ? ', fast mode' : ''}. Caps: $${budget.run_usd} run, $${budget.provider_usd} per provider, $${budget.day_usd} per day.`);
    const s = await run({
      runId: o.runId, resultsDir, cacheDir, cfg: o.cfg, budget, providers: o.providers, suites: SUITES, classOf: (id) => classOf(infos, id), prices: o.prices, redactor,
      simulated: o.simulated, mode: o.mode, maxMinutes: o.maxMinutes, harness: harnessVersion(), controllerRegion: opt.region ?? null, log: say, signal: abort.signal,
    });
    say(`${s.completed} attempts finished${s.skippedAsDone ? `, ${s.skippedAsDone} already done` : ''}. Estimated spend ${money(s.spentUsd)}${o.simulated ? ' (simulated)' : ''}.`);
    if (s.stopped) say(`Stopped early: ${s.stopped}. Continue with: pnpm bench resume ${o.runId}${o.simulated ? '' : ' --live --budget <usd>'}`);
    say(`Report: pnpm bench report ${o.runId}`);
    if (s.leftovers) {
      say(`ERROR: ${s.leftovers} resources still exist and may be costing money. Run: pnpm bench reap`);
      process.exitCode = 2;
    } else if (abort.signal.aborted) process.exitCode = 130;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    unlock();
  }
}

function prepare(): { cfg: BenchConfig; ids: string[]; mode: 'fast' | 'normal'; maxMinutes: number | null } {
  let cfg = loadConfig(configPath(need(opt.config, '--config')));
  if (opt.simulate && opt.live) throw new UsageError('Use either --simulate or --live');
  const ids = opt.simulate ? ['fake'] : list(opt.providers).length ? list(opt.providers) : cfg.providers;
  if (!ids.length) throw new UsageError('Name at least one provider with --providers, or use --simulate');
  if (new Set(ids).size !== ids.length) throw new UsageError('A provider is listed twice');
  if (opt.fast) cfg = fastConfig(cfg, ids.length);
  if (opt.simulate) cfg = forSimulator(cfg);
  return { cfg, ids, mode: opt.fast ? 'fast' : 'normal', maxMinutes: num('max-minutes', opt['max-minutes']) ?? (opt.fast ? FAST_MINUTES : null) };
}

const yes = (s: string): string => ({ yes: 'yes', no: '-', unknown: '?' })[s] ?? s;

const commands: Record<string, () => Promise<void>> = {
  async providers() {
    say(['provider', 'class', 'adapter', 'pause', 'keeps memory', 'snapshot', 'fork', 'terms', 'keys'].join('\t'));
    for (const id of ['fake', ...ADAPTER_IDS]) {
      const p = await loadProvider(id, cacheDir);
      const c = await p.capabilities();
      const i = infoOf(id);
      const miss = missingKeys(p);
      say([id, classOf(infos, id), i?.adapter_status ?? 'SIMULATED', yes(c.pause), yes(c.pausePreservesMemory), yes(c.snapshot), yes(c.fork), i ? (i.terms.cleared ? 'cleared' : 'not cleared') : '-', miss.length ? `missing ${miss.join(', ')}` : 'ready'].join('\t'));
    }
    const todo = infos.filter((p) => !ADAPTER_IDS.includes(p.id)).map((p) => p.id);
    if (todo.length) say(`\nNo adapter yet: ${todo.join(', ')}`);
  },

  async doctor() {
    const id = need(positionals[1], 'provider');
    const p = await loadProvider(id, cacheDir);
    const miss = missingKeys(p);
    if (miss.length) throw new UsageError(`${id} needs ${miss.join(', ')} in the environment`);
    try {
      await p.checkAuth();
      say(`${id}: keys work. Nothing was created.`);
    } catch (e) {
      say(`${id}: ${redactor.text(classify(e).error.message)}`);
      process.exitCode = 1;
    } finally {
      await p.close?.();
    }
  },

  async conform() {
    const id = need(positionals[1], 'provider');
    const providers = await load([id]);
    const p = mustGet(providers, id, 'provider');
    const prices = latestPriceBook(join(ROOT, 'pricing'));
    const { simulated } = guardLive(providers, prices);
    const size = { vcpus: 2, memGiB: 4, diskGiB: 10 };
    const price = mustGet(new Map(Object.entries(prices.providers)), id, 'price entry');
    const usd = num('budget', opt.budget) ?? 1;
    say(`Worst case ${money(2 * worstCase(price, p.resolveSize(size), 900))} for two sandboxes with a 15-minute limit. Cap $${usd}.`);
    const unlock = lock(resultsDir);
    try {
      const runId = newRunId();
      const ledger = new Ledger(ledgerPath(resultsDir));
      const budget = new Budget(spendPath(resultsDir), { runUsd: usd, providerUsd: usd, dayUsd: num('day-budget', opt['day-budget']) ?? usd }, runId, simulated);
      const log = (m: string): void => say(redactor.text(m));
      const res = await conform(p, { runId, ledger, budget, prices, log, redact: (s) => redactor.text(s) }, { size, image: null, ttlSeconds: 900, createTimeoutMs: 180_000 }, simulated);
      for (const r of res) say(`${r.result.padEnd(12)} ${r.check}${r.detail ? `: ${redactor.text(r.detail)}` : ''}`);
      await reap(ledger, providers, { dryRun: false, runId, log });
      const bad = res.filter((r) => r.result === 'fail').length;
      say(bad ? `${bad} checks failed. Do not use this adapter in a run yet.` : `${simulated ? 'SIMULATED: ' : ''}Passed.`);
      if (bad) process.exitCode = 1;
    } finally {
      unlock();
      await p.close?.();
    }
  },

  async plan() {
    const { cfg, ids, maxMinutes } = prepare();
    const providers = await load(ids);
    const prices = latestPriceBook(join(ROOT, 'pricing'));
    printPlan(cfg, estimate(cfg, plan(cfg, ids, 'planplanplan'), SUITES, providers, prices));
    if (maxMinutes !== null) say(`Stops starting new work after ${maxMinutes} minutes.`);
    say('Nothing was created.');
  },

  async run() {
    const { cfg, ids, mode, maxMinutes } = prepare();
    const providers = await load(ids);
    const prices = latestPriceBook(join(ROOT, 'pricing'));
    const { simulated } = guardLive(providers, prices);
    const runId = newRunId();
    printPlan(cfg, estimate(cfg, plan(cfg, ids, runId), SUITES, providers, prices));
    say();
    await execute({ runId, cfg, providers, prices, simulated, mode, maxMinutes });
    for (const p of providers.values()) await p.close?.();
  },

  async resume() {
    const runId = need(positionals[1], 'run ID');
    if (!isRunId(runId) || !existsSync(runDir(resultsDir, runId))) throw new UsageError(`No run ${runId} in ${resultsDir}`);
    const m = readManifest(resultsDir, runId);
    const providers = await load(m.providers);
    const prices = loadPriceBook(join(ROOT, 'pricing', m.price_file));
    const { simulated } = guardLive(providers, prices);
    await execute({ runId, cfg: m.config, providers, prices, simulated, mode: m.mode, maxMinutes: num('max-minutes', opt['max-minutes']) ?? (m.mode === 'fast' ? FAST_MINUTES : null) });
    for (const p of providers.values()) await p.close?.();
  },

  async reap() {
    const unlock = lock(resultsDir);
    try {
      const ledger = new Ledger(ledgerPath(resultsDir));
      const providers = new Map<string, SandboxProvider>();
      for (const id of new Set(ledger.open().map((e) => e.provider))) {
        const p = await loadProvider(id, cacheDir);
        if (missingKeys(p).length === 0) providers.set(id, p);
      }
      const r = await reap(ledger, providers, { dryRun: opt['dry-run'] ?? false, log: (m) => say(redactor.text(m)) });
      for (const x of r.found) say(`${opt['dry-run'] ? 'would delete' : 'found'} ${x.provider} ${x.kind} ${x.id} (${x.name})`);
      for (const x of r.unchecked) say(`NOT CHECKED: ${x.provider}, run ${x.runId}: its key is not set`);
      for (const x of r.unverifiable) say(`CANNOT CHECK: ${x.provider} ${x.name}: the create never answered and this provider cannot list. Look in its dashboard`);
      for (const x of r.errors) say(`ERROR: ${x.provider}, run ${x.runId}: ${redactor.text(x.message)}`);
      say(`${r.found.length} found, ${r.destroyed.length} deleted.`);
      if (r.errors.length || r.unchecked.length || r.unverifiable.length) process.exitCode = 2;
      for (const p of providers.values()) await p.close?.();
    } finally {
      unlock();
    }
  },

  async report() {
    const runId = need(positionals[1], 'run ID');
    if (!isRunId(runId) || !existsSync(rawPath(resultsDir, runId))) throw new UsageError(`No results for run ${runId}`);
    const m = readManifest(resultsDir, runId);
    const caps: Record<string, Capabilities> = {};
    for (const id of m.providers) caps[id] = await (await loadProvider(id, cacheDir)).capabilities();
    const r = buildReport({ resultsDir, runId, prices: loadPriceBook(join(ROOT, 'pricing', m.price_file)), allowStalePrices: opt['allow-stale-prices'] ?? false, caps });
    const dir = join(runDir(resultsDir, runId), 'report');
    mkdirSync(dir, { recursive: true });
    const base = `${r.simulated ? 'SIMULATED-' : ''}${r.mode === 'fast' ? 'fast-' : ''}report`;
    for (const [ext, body] of [['json', JSON.stringify(r, null, 2) + '\n'], ['csv', toCsv(r)], ['md', toMarkdown(r)]] as const) {
      writeFileSync(join(dir, `${base}.${ext}`), redactor.text(body));
      say(join(dir, `${base}.${ext}`));
    }
  },

  async explain() {
    const ref = parseMetric(need(positionals[1], 'metric'));
    const runId = opt.run ?? readdirSync(resultsDir).filter((d) => isRunId(d) && existsSync(rawPath(resultsDir, d))).sort().at(-1);
    if (!runId || !isRunId(runId)) throw new UsageError('No run found. Name one with --run');
    const all = loadRecords(rawPath(resultsDir, runId));
    const used = selectTiming(all, ref);
    const same = all.filter(({ record: r }) => r.provider === ref.provider && r.suite === ref.suite && r.case === ref.case);
    if (!same.length) throw new UsageError(`Run ${runId} has no records for ${ref.provider}/${ref.suite}/${ref.case}`);
    if (same[0]?.record.simulated) say('SIMULATED');
    say(`${positionals[1]} in run ${runId}: ${used.length} records used, ${same.length - used.length} left out`);
    for (const { record: r, file, line } of used) say(`${file}:${line}\t${r.attempt_key}\t${String(r.timings_ms[ref.metric])}\tharness ${r.versions.harness}`);
    for (const x of same.filter((s) => !used.includes(s))) say(`${x.file}:${x.line}\t${x.record.attempt_key}\tleft out: ${x.record.void ?? (x.record.status === 'ok' ? 'no such timing' : x.record.status)}`);
  },

  async compare() {
    const [a, b] = [need(positionals[1], 'first run ID'), need(positionals[2], 'second run ID')];
    for (const x of [a, b]) if (!isRunId(x) || !existsSync(rawPath(resultsDir, x))) throw new UsageError(`No results for run ${x}`);
    const [ma, mb] = [readManifest(resultsDir, a), readManifest(resultsDir, b)];
    if (ma.simulated !== mb.simulated) throw new UsageError('One run is simulated and the other is real. Refusing to compare them');
    if (ma.simulated) say('SIMULATED');
    if (ma.mode !== mb.mode) say('WARNING: one run used fast mode and the other did not');
    say(['metric', `median ${a}`, `median ${b}`, 'change', '95% interval', 'verdict'].join('\t'));
    const f = (v: number | null): string => (v === null ? '-' : `${v.toFixed(1)} ms`);
    const words = { a_lower: 'slower in second run', b_lower: 'faster in second run', tie: 'tie', not_enough_data: 'not enough batches' };
    for (const r of compareRuns(loadRecords(rawPath(resultsDir, a)), loadRecords(rawPath(resultsDir, b)))) {
      say([r.key, f(r.a), f(r.b), f(r.diff), r.ci95 ? `${f(r.ci95[0])} to ${f(r.ci95[1])}` : '-', words[r.verdict]].join('\t'));
    }
  },
};

const name = positionals[0];
const command = name ? commands[name] : undefined;
if (opt.help || !name) say(HELP);
else if (!command) {
  say(`Unknown command: ${name}\n\n${HELP}`);
  process.exitCode = 1;
} else {
  try {
    await command();
  } catch (e) {
    process.stderr.write(redactor.text(`${e instanceof UsageError ? '' : 'Error: '}${e instanceof Error ? e.message : String(e)}`) + '\n');
    process.exitCode = 1;
  }
}
