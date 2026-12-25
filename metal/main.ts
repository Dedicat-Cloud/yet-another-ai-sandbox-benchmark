#!/usr/bin/env node
/** Runs the benchmark on Firecracker microVMs on this machine, then compares cost with hosted providers. */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Budget } from '../core/budget.ts';
import { conform } from '../core/conform.ts';
import { latestPriceBook, type PriceBook } from '../core/cost.ts';
import { FAST_MINUTES } from '../core/fast.ts';
import { Ledger } from '../core/ledger.ts';
import { lock } from '../core/lock.ts';
import { reap } from '../core/reaper.ts';
import { loadRecords } from '../core/records.ts';
import { Redactor } from '../core/redact.ts';
import { ledgerPath, rawPath, readManifest, run, runDir, spendPath } from '../core/runner.ts';
import { isRunId, type SandboxProvider, type Size } from '../core/types.ts';
import { capacity, FirecrackerProvider, hostFacts, type HostFacts } from '../providers/firecracker/index.ts';
import { ADAPTER_IDS, loadProvider } from '../providers/registry.ts';
import { SUITES } from '../suites/index.ts';
import { metalConfig } from './config.ts';
import { hourly, serverHourly, serverPrice, type Server } from './cost.ts';
import { buildMetal, DISCLOSURE, hourlyMarkdown, metalMarkdown, type ServerFile } from './report.ts';

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, '..');
const VERSION = 'v1.18.0';
const SIZE: Size = { vcpus: 2, memGiB: 4, diskGiB: 10 };
const HELP = `Self-hosted Firecracker benchmark

  metal cost --server-monthly 250      compare a server's price with hosted list prices; runs nothing
  metal doctor                         check that this machine can run microVMs
  metal setup                          download Firecracker, build the guest image, set up NAT (root)
  metal conform                        test the microVM runner
  metal run --server-monthly 250       run the benchmark (root)
  metal resume <run_id>                continue a run
  metal report <run_id>                write the report; add --hosted to use real hosted runs
  metal reap                           delete leftover microVMs
  metal teardown                       remove the NAT rules that setup added

Options
  --server-monthly <usd>   what this server costs a month
  --ops-monthly <usd>      your cost to run it, 0 by default
  --server-mem <GiB>, --server-threads <n>   for "cost", when the server is not this machine
  --fast                   about ${FAST_MINUTES} minutes: three density levels, short waits
  --max-minutes <n>        stop starting new work after n minutes
  --max-density <n>        most microVMs at once
  --cpu-overcommit <n>     vCPUs sold per thread: 4 for "run", which searches for the best level; 1 for "cost"
  --no-network             no network in the guests; skips the outbound check
  --hosted <id,id>         hosted run IDs to compare with, from --hosted-results (default: results)
  --firecracker <version>  default ${VERSION}
  --kernel <file>          use your own guest kernel
  --state <dir>            where VM disks go; default metal/assets/state
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'server-monthly': { type: 'string' }, 'ops-monthly': { type: 'string' }, 'server-mem': { type: 'string' }, 'server-threads': { type: 'string' }, fast: { type: 'boolean' }, 'max-minutes': { type: 'string' },
    'max-density': { type: 'string' }, 'cpu-overcommit': { type: 'string' }, 'no-network': { type: 'boolean' }, hosted: { type: 'string' }, 'hosted-results': { type: 'string' }, firecracker: { type: 'string' },
    kernel: { type: 'string' }, state: { type: 'string' }, results: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});

class UsageError extends Error {}
const say = (s = ''): void => void process.stdout.write(s + '\n');
const num = (name: keyof typeof opt): number | null => {
  const s = opt[name];
  if (typeof s !== 'string') return null;
  const v = Number(s);
  if (!Number.isFinite(v) || v < 0 || s.trim() === '') throw new UsageError(`--${name} must be a number >= 0`);
  return v;
};

const assetsDir = join(HERE, 'assets');
const stateDir = resolve(opt.state ?? join(assetsDir, 'state'));
/** Kept apart from hosted runs, so a server's cost never counts against a hosted budget. */
const resultsDir = resolve(opt.results ?? join(ROOT, 'results', 'metal'));
const version = opt.firecracker ?? VERSION;
const prices = (): PriceBook => latestPriceBook(join(ROOT, 'pricing'));
const isRoot = process.getuid?.() === 0;

function provider(network = !opt['no-network']): FirecrackerProvider {
  mkdirSync(stateDir, { recursive: true });
  return new FirecrackerProvider({ stateDir, assetsDir, version, network });
}
function server(host: HostFacts | null): Server {
  const monthlyUsd = num('server-monthly');
  if (!monthlyUsd) throw new UsageError('Say what the server costs: --server-monthly <usd>');
  return { monthlyUsd, opsMonthlyUsd: num('ops-monthly') ?? 0, memGiB: num('server-mem') ?? host?.memGiB ?? 0, threads: num('server-threads') ?? host?.threads ?? 0 };
}
/** Every hosted provider with a price, at the size it would sell for ours. */
async function hostedSizes(): Promise<Map<string, Size>> {
  const m = new Map<string, Size>();
  for (const id of ADAPTER_IDS) m.set(id, (await loadProvider(id, join(ROOT, '.cache'))).resolveSize(SIZE));
  return m;
}
const has = (cmd: string): boolean => {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

function doctor(): boolean {
  mkdirSync(stateDir, { recursive: true });
  const h = hostFacts(stateDir);
  let ok = true;
  const line = (good: boolean | null, s: string): void => {
    if (good === false) ok = false;
    say(`${good === null ? 'WARN' : good ? 'ok  ' : 'FAIL'} ${s}`);
  };
  line(process.platform === 'linux', `Linux, kernel ${h.kernel}, ${h.arch}`);
  line(h.kvm, h.kvm ? '/dev/kvm opens' : '/dev/kvm does not open. Turn on virtualization in the BIOS and load the kvm module, or run as root');
  if (h.virtualized) line(null, 'This machine is itself a virtual machine. Results would not be bare metal');
  line(isRoot, isRoot ? 'running as root' : 'not root. setup and networking need it');
  for (const c of ['cp', 'timeout', 'mkfs.ext4', 'ip', 'iptables', 'curl', 'docker']) line(has(c), `${c} ${has(c) ? 'found' : 'is missing'}`);
  for (const f of ['firecracker', 'vmlinux', 'rootfs.ext4', 'scratch.ext4']) line(existsSync(join(assetsDir, f)) ? true : null, `${f} ${existsSync(join(assetsDir, f)) ? 'ready' : 'not there yet; run pnpm metal setup'}`);
  line(h.free_disk_gib > 40 ? true : null, `${h.free_disk_gib.toFixed(0)} GiB free for VM disks`);
  say(`     ${h.cpu}, ${h.threads} threads, ${h.memGiB.toFixed(0)} GiB RAM. Fits ${capacity(SIZE, h, 1)} microVMs of 2 vCPU / 4 GiB without sharing threads, ${capacity(SIZE, h, 4)} at 4 vCPUs per thread.`);
  return ok;
}

const NAT = ['-s', '172.30.0.0/16', '!', '-d', '172.30.0.0/16', '-m', 'comment', '--comment', 'yaasb', '-j', 'MASQUERADE'];
const FORWARD = [['-i', 'yaasb+', '-m', 'comment', '--comment', 'yaasb', '-j', 'ACCEPT'], ['-o', 'yaasb+', '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-m', 'comment', '--comment', 'yaasb', '-j', 'ACCEPT']];
const ipt = (...a: string[]): boolean => {
  try {
    execFileSync('iptables', a, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
function natUp(): void {
  const cur = readFileSync('/proc/sys/net/ipv4/ip_forward', 'utf8').trim();
  if (cur !== '1') {
    writeFileSync(join(assetsDir, 'ip_forward.before'), cur);
    writeFileSync('/proc/sys/net/ipv4/ip_forward', '1');
  }
  if (!ipt('-t', 'nat', '-C', 'POSTROUTING', ...NAT) && !ipt('-t', 'nat', '-A', 'POSTROUTING', ...NAT)) throw new Error('Could not add the NAT rule');
  for (const f of FORWARD) if (!ipt('-C', 'FORWARD', ...f) && !ipt('-I', 'FORWARD', ...f)) throw new Error('Could not add a forwarding rule');
}
function natDown(): void {
  while (ipt('-t', 'nat', '-D', 'POSTROUTING', ...NAT));
  for (const f of FORWARD) while (ipt('-D', 'FORWARD', ...f));
  const before = join(assetsDir, 'ip_forward.before');
  if (existsSync(before)) writeFileSync('/proc/sys/net/ipv4/ip_forward', readFileSync(before));
}

async function execute(runId: string, s: ServerFile, cfg = metalConfig({ size: SIZE, max: s.capacity, fast: opt.fast ?? false }), mode: 'fast' | 'normal' = opt.fast ? 'fast' : 'normal'): Promise<void> {
  const unlock = lock(resultsDir);
  const abort = new AbortController();
  const stop = (): void => {
    say('\nStopping and deleting microVMs.');
    abort.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const p = provider();
    await p.checkAuth();
    if (!opt['no-network']) natUp();
    mkdirSync(runDir(resultsDir, runId), { recursive: true });
    writeFileSync(join(runDir(resultsDir, runId), 'server.json'), JSON.stringify(s, null, 2) + '\n');
    const book: PriceBook = { file: 'your-server', checked: new Date().toISOString().slice(0, 10), currency: 'USD', providers: { firecracker: serverPrice(s.server, p.resolveSize(SIZE), s.capacity) } };
    let harness = 'unknown';
    try {
      harness = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      // Not a Git checkout.
    }
    const r = await run({
      runId, resultsDir, cacheDir: join(ROOT, '.cache'), cfg, budget: cfg.budget, providers: new Map<string, SandboxProvider>([['firecracker', p]]), suites: SUITES, classOf: () => 'other', prices: book,
      redactor: Redactor.fromEnv(process.env), simulated: false, mode, maxMinutes: num('max-minutes') ?? (mode === 'fast' ? FAST_MINUTES : null), harness, controllerRegion: 'same machine', log: say, signal: abort.signal,
    });
    say(`${r.completed} attempts finished${r.skippedAsDone ? `, ${r.skippedAsDone} already done` : ''}.`);
    if (r.stopped) say(`Stopped early: ${r.stopped}. Continue with: pnpm metal resume ${runId}`);
    if (r.leftovers) {
      say(`ERROR: ${r.leftovers} microVMs are left. Run: pnpm metal reap`);
      process.exitCode = 2;
    }
    say(`Report: pnpm metal report ${runId}`);
  } finally {
    unlock();
  }
}

const needRun = (): string => {
  const id = positionals[1] ?? '';
  if (!isRunId(id) || !existsSync(runDir(resultsDir, id))) throw new UsageError(`No run ${JSON.stringify(id)} in ${resultsDir}`);
  return id;
};
const needRoot = (): void => {
  if (!isRoot) throw new UsageError('Run this as root');
};
const newId = (): string => new Date().toISOString().slice(2, 19).replace(/\D/g, '') + randomBytes(2).toString('hex');

const commands: Record<string, () => Promise<void> | void> = {
  async cost() {
    mkdirSync(stateDir, { recursive: true });
    const s = server(hostFacts(stateDir));
    const cap = Math.min(capacity(SIZE, s, num('cpu-overcommit') ?? 1), num('max-density') ?? Infinity);
    if (cap < 1) throw new UsageError('That server is too small for one 2 vCPU / 4 GiB sandbox');
    say(DISCLOSURE.replaceAll('**', ''));
    say('\nList prices only. Nothing was measured, and hosted plan fees and data transfer are left out.\n');
    say(hourlyMarkdown(hourly(prices(), await hostedSizes(), s, cap), s, cap));
  },
  doctor() {
    if (!doctor()) process.exitCode = 1;
  },
  setup() {
    needRoot();
    mkdirSync(assetsDir, { recursive: true });
    const sh = (f: string, ...a: string[]): void => void execFileSync('bash', [join(HERE, f), ...a], { stdio: 'inherit' });
    if (opt.kernel) copyFileSync(opt.kernel, join(assetsDir, 'vmlinux'));
    sh('fetch-firecracker.sh', assetsDir, version);
    sh('build-image.sh', assetsDir, String(SIZE.diskGiB));
    if (!opt['no-network']) natUp();
    if (!doctor()) process.exitCode = 1;
  },
  teardown() {
    needRoot();
    natDown();
    say('Removed the NAT and forwarding rules. metal/assets still holds the downloads.');
  },
  async conform() {
    const p = provider();
    await p.checkAuth();
    if (!opt['no-network']) natUp();
    const unlock = lock(resultsDir);
    try {
      const runId = newId();
      const ledger = new Ledger(ledgerPath(resultsDir));
      const free: Server = { monthlyUsd: 0.01, opsMonthlyUsd: 0, memGiB: 0, threads: 0 };
      const book: PriceBook = { file: 'your-server', checked: '2026-01-01', currency: 'USD', providers: { firecracker: serverPrice(free, p.resolveSize(SIZE), 1) } };
      const res = await conform(p, { runId, ledger, budget: new Budget(spendPath(resultsDir), { runUsd: 1, providerUsd: 1, dayUsd: 1e9 }, runId, false), prices: book, log: say }, { size: SIZE, image: null, ttlSeconds: 900, createTimeoutMs: 120_000 }, false);
      for (const r of res) say(`${r.result.padEnd(12)} ${r.check}${r.detail ? `: ${r.detail}` : ''}`);
      await reap(ledger, new Map([['firecracker', p]]), { dryRun: false, runId, log: say });
      if (res.some((r) => r.result === 'fail')) process.exitCode = 1;
    } finally {
      unlock();
    }
  },
  async run() {
    mkdirSync(stateDir, { recursive: true });
    const host = hostFacts(stateDir);
    const s = server(host);
    if (!host.kvm) throw new UsageError('/dev/kvm does not open. Run: pnpm metal doctor');
    if (!opt['no-network']) needRoot();
    const over = num('cpu-overcommit') ?? 4;
    const max = Math.min(capacity(SIZE, host, over), num('max-density') ?? Infinity);
    if (max < 1) throw new UsageError('This machine is too small for one 2 vCPU / 4 GiB microVM');
    if (host.virtualized) say('WARNING: this machine is itself a virtual machine. The report will say so.');
    const runId = newId();
    say(`Run ${runId}. Up to ${max} microVMs at once. The server costs $${serverHourly(s).toFixed(4)} an hour. Nothing is billed by this tool.`);
    await execute(runId, { server: s, host, capacity: max, cpu_overcommit: over, size: SIZE, firecracker: `Firecracker ${version}` });
  },
  async resume() {
    const id = needRun();
    const m = readManifest(resultsDir, id);
    await execute(id, JSON.parse(readFileSync(join(runDir(resultsDir, id), 'server.json'), 'utf8')) as ServerFile, m.config, m.mode);
  },
  async report() {
    const id = needRun();
    const s = JSON.parse(readFileSync(join(runDir(resultsDir, id), 'server.json'), 'utf8')) as ServerFile;
    // The price can be changed afterwards without running again.
    if (opt['server-monthly'] !== undefined) s.server = { ...server(s.host) };
    else if (opt['ops-monthly'] !== undefined) s.server.opsMonthlyUsd = num('ops-monthly') ?? 0;
    const from = resolve(opt['hosted-results'] ?? join(ROOT, 'results'));
    const hosted = (opt.hosted ?? '').split(',').map((x) => x.trim()).filter(Boolean).flatMap((h) => {
      if (!isRunId(h) || !existsSync(rawPath(from, h))) throw new UsageError(`No hosted run ${h} in ${from}`);
      const rows = loadRecords(rawPath(from, h));
      if (rows.some((r) => r.record.simulated)) throw new UsageError(`Run ${h} is simulated. Compare with real runs only`);
      return rows;
    });
    const r = buildMetal({ manifest: readManifest(resultsDir, id), server: s, records: loadRecords(rawPath(resultsDir, id)), hosted, prices: prices(), sizes: await hostedSizes() });
    const dir = join(runDir(resultsDir, id), 'report');
    mkdirSync(dir, { recursive: true });
    const base = join(dir, `metal-${r.mode === 'fast' ? 'fast-' : ''}report`);
    writeFileSync(`${base}.json`, JSON.stringify(r, null, 2) + '\n');
    writeFileSync(`${base}.md`, metalMarkdown(r));
    say(`${base}.json\n${base}.md`);
  },
  async reap() {
    const unlock = lock(resultsDir);
    try {
      const r = await reap(new Ledger(ledgerPath(resultsDir)), new Map([['firecracker', provider()]]), { dryRun: false, log: say });
      say(`${r.found.length} found, ${r.destroyed.length} deleted.`);
      if (r.errors.length) {
        for (const e of r.errors) say(`ERROR: ${e.message}`);
        process.exitCode = 2;
      }
    } finally {
      unlock();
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
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
