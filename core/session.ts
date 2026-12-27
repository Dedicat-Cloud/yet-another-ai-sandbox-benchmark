import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Budget } from './budget.ts';
import { now, sleep, withTimeout } from './clock.ts';
import { type PriceBook, type Cost, costOf, worstCase } from './cost.ts';
import { HarnessError, ProviderError, UnsupportedError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import { countRequests, type NetCount } from './netcount.ts';
import { ownedBy, resourcePrefix } from './types.ts';
import type { Command, ExecResult, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef, Usage, UsageSegment } from './types.ts';

export const shq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

export interface RunDeps {
  redact?: (s: string) => string;
  runId: string;
  ledger: Ledger;
  budget: Budget;
  prices: PriceBook;
  log: (msg: string) => void;
}

export interface SandboxOptions {
  size: Size;
  image: string | null;
  ttlSeconds: number;
  createTimeoutMs: number;
}

export interface TimedExec extends ExecResult {
  /** Controller-observed time. */
  outerMs: number;
  /** Time inside the sandbox, measured by the probe there. null if the probe is not installed. */
  innerMs: number | null;
  net: NetCount;
}

const PROBE_DIR = join(import.meta.dirname, '..', 'probe', 'dist');

/** How often to look for a sandbox whose create call failed, because some APIs list with a delay. */
const SWEEP_DELAYS_MS = [0, 2_000, 5_000];

/** One paid sandbox: budget, ledger, clock and guaranteed cleanup. Suites never call an adapter's create or destroy. */
export class Session {
  readonly provider: SandboxProvider;
  readonly spec: SandboxSpec;
  readonly timings: Record<string, number> = {};
  readonly net: NetCount = { requests: 0, suspectedRetries: 0 };
  handle!: SandboxHandle;
  measured: Record<string, unknown> | null = null;
  createdAt = 0;
  private readonly deps: RunDeps;
  private readonly opts: SandboxOptions;
  private reservation: string | null = null;
  private segments: UsageSegment[] = [];
  private segStart: number | null = null;
  private segState: UsageSegment['state'] = 'running';
  private cpuActiveMs: number | null = null;
  private probe: string | null = null;
  private destroyed = false;
  private earlyId: string | null = null;
  private snapshots: SnapshotRef[] = [];

  constructor(deps: RunDeps, provider: SandboxProvider, opts: SandboxOptions) {
    this.deps = deps;
    this.provider = provider;
    this.opts = opts;
    this.spec = {
      runId: deps.runId,
      name: `${resourcePrefix(deps.runId)}${randomBytes(5).toString('hex')}`,
      size: provider.resolveSize(opts.size),
      image: opts.image,
      ttlSeconds: opts.ttlSeconds,
      onId: (id) => {
        this.earlyId = id;
        deps.ledger.write('created', { runId: deps.runId, provider: provider.id, kind: 'sandbox', name: this.spec.name, id });
      },
    };
  }

  private async counted<T>(fn: () => Promise<T>): Promise<{ value: T; net: NetCount }> {
    const { result, net } = await countRequests(fn);
    this.net.requests += net.requests;
    this.net.suspectedRetries += net.suspectedRetries;
    if (result.status === 'rejected') throw result.reason;
    return { value: result.value, net };
  }

  private setState(next: UsageSegment['state'] | null, t = now()): void {
    if (this.segStart !== null) this.segments.push({ state: this.segState, ms: t - this.segStart });
    this.segStart = next === null ? null : t;
    if (next) this.segState = next;
  }

  async open(restoreFrom?: SnapshotRef): Promise<void> {
    const { ledger, budget, prices, runId } = this.deps;
    const p = this.provider;
    const price = prices.providers[p.id];
    if (!price) throw new HarnessError(`No price entry for ${p.id}, so its spend cannot be capped`);
    this.reservation = budget.reserve(p.id, worstCase(price, this.spec.size, this.opts.ttlSeconds));
    ledger.write('intent', { runId, provider: p.id, kind: 'sandbox', name: this.spec.name });

    const t0 = now();
    this.createdAt = t0;
    // Billing is assumed to start at the request. That is the conservative reading.
    this.setState('running');
    try {
      const make = async (): Promise<SandboxHandle> => {
        if (!restoreFrom) return p.create(this.spec);
        if (!p.restore) throw new UnsupportedError(`${p.id} has no restore`);
        return p.restore(restoreFrom, this.spec);
      };
      const { value } = await this.counted(() =>
        withTimeout(make(), this.opts.createTimeoutMs, 'create', (late) => {
          void p.destroy(late).catch(() => undefined);
        }),
      );
      this.handle = value;
    } catch (e) {
      await this.sweepAfterFailedCreate();
      throw e;
    }
    this.timings['create_ms'] = now() - t0;
    ledger.write('created', { runId, provider: p.id, kind: 'sandbox', name: this.spec.name, id: this.handle.id });
  }

  /** The provider may have made the sandbox even though the call failed. Look for it by name and delete it. */
  private async sweepAfterFailedCreate(): Promise<void> {
    const { ledger, runId, log } = this.deps;
    const p = this.provider;
    let listed = false;
    let removed = false;
    if (this.earlyId) {
      try {
        await withTimeout(p.destroy({ id: this.earlyId, name: this.spec.name }), 60_000, 'destroy');
        removed = true;
      } catch (e) {
        log(`${p.id}: could not destroy ${this.earlyId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    for (const d of removed ? [] : SWEEP_DELAYS_MS) {
      await sleep(d);
      try {
        const mine = (await p.listOwned(runId)).filter((r) => r.kind === 'sandbox' && r.name === this.spec.name && ownedBy(runId, r.name));
        listed = true;
        for (const r of mine) {
          await p.destroy(r);
          removed = true;
          log(`${p.id}: create failed but left ${r.id}; destroyed it`);
        }
        if (removed) break;
      } catch (e) {
        log(`${p.id}: could not check for a leftover sandbox: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.setState(null);
    this.destroyed = true;
    // If nothing turned up, the entry stays open so that the end-of-run reap looks again.
    if (removed) ledger.write('destroyed', { runId, provider: p.id, kind: 'sandbox', name: this.spec.name });
    if (listed && !removed && !p.unlistable?.has('sandbox')) this.segments = [];
    const cost = this.cost();
    if (this.reservation) this.deps.budget.settle(this.reservation, cost?.usd ?? null);
  }

  /** Uploads the static probe that matches the guest's architecture. */
  async installProbe(): Promise<void> {
    if (this.probe) return;
    const u = await this.exec('uname -m', 30_000);
    const arch = { x86_64: 'amd64', aarch64: 'arm64', arm64: 'arm64' }[u.stdout.trim()];
    if (!arch) throw new ProviderError(`Unknown guest architecture: ${JSON.stringify(u.stdout.trim())}`);
    const file = join(PROBE_DIR, `probe-linux-${arch}`);
    if (!existsSync(file)) throw new HarnessError(`${file} is missing; run pnpm probe:build`);
    const dest = `${this.handle.workdir}/.yaasb-probe`;
    await this.provider.upload(this.handle, readFileSync(file), dest);
    const r = await this.exec(`chmod +x ${shq(dest)} && ${shq(dest)} info`, 60_000);
    if (r.exitCode !== 0) throw new ProviderError(`The probe did not run: ${r.stderr.slice(0, 300)}`);
    this.probe = dest;
    this.measured = JSON.parse(r.stdout) as Record<string, unknown>;
    // Few providers say where a sandbox runs. The nearest Cloudflare site is a hint. Its reply also holds an IP address, which stays there.
    if (this.provider.id !== 'fake') {
      const t = await this.exec("curl -s -m 5 https://www.cloudflare.com/cdn-cgi/trace | grep -E '^(colo|loc)='", 20_000).catch(() => null);
      for (const [k, name] of [['colo', 'net_colo'], ['loc', 'net_country']] as const) this.measured[name] = t?.stdout.match(new RegExp(`^${k}=(\\w{2,4})$`, 'm'))?.[1] ?? null;
    }
  }

  get probePath(): string {
    if (!this.probe) throw new HarnessError('Probe is not installed');
    return this.probe;
  }

  async exec(cmd: string, timeoutMs: number, extra: Pick<Command, 'cwd' | 'env'> = {}): Promise<TimedExec> {
    const wrapped = this.probe ? `${shq(this.probe)} time -- ${shq(cmd)}` : cmd;
    const t0 = now();
    const { value, net } = await this.counted(() =>
      // The provider gets the real limit. Ours is later, so its own timeout error can arrive first.
      withTimeout(this.provider.exec(this.handle, { cmd: wrapped, timeoutMs, ...extra }), timeoutMs + 15_000, 'exec'),
    );
    const outerMs = now() - t0;
    let innerMs: number | null = null;
    // Some providers merge stderr into stdout, so look in both.
    const strip = (s: string): string =>
      s.replace(/\n?@@yaasb (\{.*?\})\n?/g, (_, j: string) => {
        innerMs = (JSON.parse(j) as { inner_ms: number }).inner_ms;
        return '';
      });
    return { exitCode: value.exitCode, stdout: strip(value.stdout), stderr: strip(value.stderr), outerMs, innerMs, net };
  }

  /** Reads CPU time used, which active-CPU providers bill on. Unknown stays null. */
  async readCpu(): Promise<void> {
    if (!this.probe || this.destroyed) return;
    try {
      const r = await this.exec(`${shq(this.probe)} info`, 30_000);
      const v = (JSON.parse(r.stdout) as { cpu_used_ms: unknown }).cpu_used_ms;
      const before = this.measured?.['cpu_used_ms'];
      // The counter may be the host's. The part used before we measured is counted only if it fits our lifetime.
      if (typeof v === 'number' && typeof before === 'number') {
        const max = (now() - this.createdAt) * this.spec.size.vcpus;
        this.cpuActiveMs = v <= max ? v : v - before;
      }
    } catch {
      this.cpuActiveMs = null;
    }
  }

  async pause(): Promise<{ ref: Awaited<ReturnType<NonNullable<SandboxProvider['pause']>>>; ms: number }> {
    if (!this.provider.pause) throw new UnsupportedError(`${this.provider.id} has no pause`);
    const t0 = now();
    const { value } = await this.counted(() => (this.provider.pause as NonNullable<SandboxProvider['pause']>)(this.handle));
    this.setState('paused');
    return { ref: value, ms: now() - t0 };
  }

  async resume(ref: Awaited<ReturnType<NonNullable<SandboxProvider['pause']>>>): Promise<number> {
    if (!this.provider.resume) throw new UnsupportedError(`${this.provider.id} has no resume`);
    this.setState('running');
    const t0 = now();
    const { value } = await this.counted(() => (this.provider.resume as NonNullable<SandboxProvider['resume']>)(ref));
    this.handle = value;
    return now() - t0;
  }

  async snapshot(): Promise<SnapshotRef> {
    if (!this.provider.snapshot || !this.provider.deleteSnapshot) throw new UnsupportedError(`${this.provider.id} has no snapshot`);
    const { ledger, runId } = this.deps;
    const name = `${this.spec.name}-s${this.snapshots.length}`;
    ledger.write('intent', { runId, provider: this.provider.id, kind: 'snapshot', name });
    const { value } = await this.counted(() => (this.provider.snapshot as NonNullable<SandboxProvider['snapshot']>)(this.handle, name));
    ledger.write('created', { runId, provider: this.provider.id, kind: 'snapshot', name, id: value.id });
    this.snapshots.push(value);
    return value;
  }

  usage(): Usage {
    const segments = [...this.segments];
    if (this.segStart !== null) segments.push({ state: this.segState, ms: now() - this.segStart });
    return { segments, size: this.spec.size, cpuActiveMs: this.cpuActiveMs, creations: this.segments.length + (this.segStart === null ? 0 : 1) > 0 ? 1 : 0, egressGiB: null };
  }

  cost(): Cost | null {
    const p = this.deps.prices.providers[this.provider.id];
    return p ? costOf(p, this.usage()) : null;
  }

  /** Destroy is retried because cleanup matters more than purity here. */
  async close(): Promise<void> {
    if (this.destroyed) return;
    const { ledger, runId, budget, log } = this.deps;
    const p = this.provider;
    for (const s of this.snapshots) {
      try {
        await p.deleteSnapshot?.(s);
        ledger.write('destroyed', { runId, provider: p.id, kind: 'snapshot', name: s.name, id: s.id });
      } catch (e) {
        log(`${p.id}: could not delete snapshot ${s.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    let ended = now();
    if (this.handle) {
      const t0 = now();
      for (let i = 0; ; i++) {
        ended = now();
        try {
          await withTimeout(p.destroy(this.handle), 60_000, 'destroy');
          this.destroyed = true;
          ledger.write('destroyed', { runId, provider: p.id, kind: 'sandbox', name: this.spec.name, id: this.handle.id });
          this.timings['destroy_ms'] = now() - t0;
          break;
        } catch (e) {
          if (i === 2) {
            log(`${p.id}: could not destroy ${this.handle.id}: ${e instanceof Error ? e.message : String(e)}. The reaper will try again`);
            break;
          }
          await sleep(500 * 2 ** i);
        }
      }
    }
    // Billed until the delete that worked was sent. Modal takes 33 s to confirm one, and does not charge for it.
    this.setState(null, this.destroyed ? ended : now());
    // An undestroyed sandbox keeps billing, so its full reservation stays.
    if (this.reservation) budget.settle(this.reservation, this.destroyed ? (this.cost()?.usd ?? null) : null);
  }
}
