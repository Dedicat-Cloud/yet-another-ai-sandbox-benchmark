import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { sleep } from '../../core/clock.ts';
import { ProviderError, QuotaError, TimeoutError, UnsupportedError } from '../../core/errors.ts';
import { rng, type Rng } from '../../core/rng.ts';
import { ownedBy } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';

export interface FakeOptions {
  /** Sandbox directories live here, so a new process can still find and reap them. */
  stateDir: string;
  seed?: string;
  createMs?: (r: Rng) => number;
  resumeMs?: (r: Rng) => number;
  capabilities?: Partial<Capabilities>;
  /** Running sandboxes allowed at once. */
  quota?: number;
  faults?: {
    /** The first N creates make the sandbox, then never answer. */
    createHangs?: number;
    /** The first N creates make the sandbox, then return an error. */
    createErrorsAfterMaking?: number;
    /** Behave like a provider that cannot list: `listOwned` returns nothing. */
    unlistable?: boolean;
    /** Chance that a create fails cleanly. */
    createErrorRate?: number;
    /** Chance that a ready sandbox dies within a second. */
    diesAfterReadyRate?: number;
    /** Kill every process on pause, so that resume looks like a reboot. */
    restartOnResume?: boolean;
    /** Repeat the create request over HTTP this many times, the way an SDK with hidden retries does. */
    hiddenRetries?: number;
    /** `destroy` reports success but does nothing, this many times. */
    destroyLies?: number;
    /** Text added to error messages, to test redaction. */
    leakText?: string;
  };
}

interface Meta {
  id: string;
  name: string;
  runId: string;
  state: 'running' | 'paused' | 'dead';
  size: Size;
}

const isolatedEnv = (dir: string, id: string): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir, TMPDIR: join(dir, 'tmp'), LANG: 'C.UTF-8', YAASB_FAKE_ID: id, YAASB_NO_INSTALL: '1',
});

/**
 * The simulator. It has no isolation: commands run on this machine, in a directory of their own.
 * That is what lets the suites be proved for real, while every number it produces stays labeled simulated.
 */
export class FakeProvider implements SandboxProvider {
  readonly id = 'fake';
  readonly sdkVersion = 'simulated';
  readonly envVars = [] as const;
  readonly retryPolicy = 'SIMULATED provider. No retries unless a test asks for them.';
  readonly calls: string[] = [];
  readonly unlistable: ReadonlySet<ResourceRef['kind']>;
  private readonly o: FakeOptions;
  private readonly r: Rng;
  private readonly f: NonNullable<FakeOptions['faults']>;
  private server: Server | null = null;

  constructor(o: FakeOptions) {
    this.o = o;
    this.r = rng(o.seed ?? 'fake');
    this.f = { ...o.faults };
    this.unlistable = new Set(this.f.unlistable ? (['sandbox', 'snapshot'] as const) : []);
    mkdirSync(join(o.stateDir, 'sandboxes'), { recursive: true });
    mkdirSync(join(o.stateDir, 'snapshots'), { recursive: true });
  }

  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'no', exposePort: 'no', customImage: 'no', labels: 'yes', ...this.o.capabilities };
  }
  resolveSize(s: Size): Size {
    return { ...s, diskGiB: s.diskGiB ?? 10 };
  }
  async checkAuth(): Promise<void> {}

  private dir(id: string): string {
    return join(this.o.stateDir, 'sandboxes', id);
  }
  private meta(id: string): Meta | null {
    const p = join(this.dir(id), 'meta.json');
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Meta) : null;
  }
  private save(m: Meta): void {
    writeFileSync(join(this.dir(m.id), 'meta.json'), JSON.stringify(m));
  }
  private all(): Meta[] {
    return readdirSync(join(this.o.stateDir, 'sandboxes')).map((id) => this.meta(id)).filter((m): m is Meta => m !== null);
  }
  private msg(s: string): string {
    return this.f.leakText ? `${s} (${this.f.leakText})` : s;
  }

  private make(spec: SandboxSpec): SandboxHandle {
    const id = `fk_${randomBytes(6).toString('hex')}`;
    mkdirSync(join(this.dir(id), 'root', 'tmp'), { recursive: true });
    this.save({ id, name: spec.name, runId: spec.runId, state: 'running', size: spec.size });
    return { provider: this.id, id, name: spec.name, workdir: join(this.dir(id), 'root'), documentedSize: spec.size, raw: null };
  }

  private async hiddenRequests(n: number): Promise<void> {
    if (!this.server) {
      const s = createServer((_q, a) => a.writeHead(503).end());
      await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
      s.unref();
      this.server = s;
    }
    const url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1/sandboxes`;
    for (let i = 0; i <= n; i++) await (await fetch(url, { method: 'POST', body: '{}' })).text();
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    this.calls.push('create');
    if (this.f.hiddenRetries !== undefined) await this.hiddenRequests(this.f.hiddenRetries);
    await sleep(this.o.createMs?.(this.r) ?? 5 + 20 * this.r());
    if (this.all().filter((m) => m.state === 'running').length >= (this.o.quota ?? Infinity)) throw new QuotaError(this.msg('concurrency limit reached'), { code: 'quota_exceeded', httpStatus: 429 });
    if (this.r() < (this.f.createErrorRate ?? 0)) throw new ProviderError(this.msg('simulated create failure'), { code: 'internal', httpStatus: 500 });
    const h = this.make(spec);
    if (this.f.unlistable && !this.f.createHangs) spec.onId?.(h.id);
    if ((this.f.createHangs ?? 0) > 0) {
      this.f.createHangs = (this.f.createHangs as number) - 1;
      return new Promise(() => undefined);
    }
    if ((this.f.createErrorsAfterMaking ?? 0) > 0) {
      this.f.createErrorsAfterMaking = (this.f.createErrorsAfterMaking as number) - 1;
      throw new ProviderError(this.msg('connection reset'), { code: 'ECONNRESET' });
    }
    if (this.r() < (this.f.diesAfterReadyRate ?? 0)) {
      setTimeout(() => {
        const m = this.meta(h.id);
        if (m) this.save({ ...m, state: 'dead' });
      }, 200).unref();
    }
    return h;
  }

  private live(id: string): Meta {
    const m = this.meta(id);
    if (!m || m.state === 'dead') throw new ProviderError(this.msg(`sandbox ${id} not found`), { code: 'not_found', httpStatus: 404 });
    if (m.state === 'paused') throw new ProviderError(`sandbox ${id} is paused`, { code: 'conflict', httpStatus: 409 });
    return m;
  }

  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    this.live(h.id);
    return new Promise((resolve, reject) => {
      const p = spawn('sh', ['-c', c.cmd], { cwd: c.cwd ?? h.workdir, env: { ...isolatedEnv(h.workdir, h.id), ...c.env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
      p.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
      let timedOut = false;
      const t = setTimeout(() => {
        timedOut = true;
        kill(-(p.pid ?? 0), 'SIGKILL');
      }, c.timeoutMs);
      p.on('error', reject);
      p.on('exit', (code, sig) => {
        clearTimeout(t);
        // A background process may hold the pipes open, so do not wait for `close`.
        setTimeout(() => {
          p.stdout.destroy();
          p.stderr.destroy();
          if (timedOut) reject(new TimeoutError(`command exceeded ${c.timeoutMs} ms`));
          else resolve({ exitCode: code ?? (sig ? 137 : 1), stdout: out, stderr: err });
        }, 3);
      });
    });
  }

  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    this.live(h.id);
    this.inside(h, path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    this.live(h.id);
    this.inside(h, path);
    if (!existsSync(path)) throw new ProviderError(`${path} not found`, { code: 'not_found', httpStatus: 404 });
    return readFileSync(path);
  }
  private inside(h: SandboxHandle, path: string): void {
    if (!join(path).startsWith(h.workdir + '/')) throw new ProviderError(`${path} is outside the sandbox`, { code: 'invalid_path', httpStatus: 400 });
  }

  /** Processes started in this sandbox, found by the marker in their environment. Linux only. */
  private pids(id: string): number[] {
    if (process.platform !== 'linux') return [];
    const mark = `YAASB_FAKE_ID=${id}`;
    return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number).filter((pid) => {
      try {
        return pid !== process.pid && readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(mark);
      } catch {
        return false;
      }
    });
  }

  async pause(h: SandboxHandle): Promise<PauseRef> {
    if ((await this.capabilities()).pause !== 'yes') throw new UnsupportedError('fake has no pause');
    const m = this.live(h.id);
    for (const p of this.pids(h.id)) kill(p, this.f.restartOnResume ? 'SIGKILL' : 'SIGSTOP');
    this.save({ ...m, state: 'paused' });
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await sleep(this.o.resumeMs?.(this.r) ?? 5 + 10 * this.r());
    const m = this.meta(ref.id);
    if (!m || m.state === 'dead') throw new ProviderError('not found', { code: 'not_found', httpStatus: 404 });
    for (const p of this.pids(ref.id)) kill(p, 'SIGCONT');
    this.save({ ...m, state: 'running' });
    return ref.handle;
  }

  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    const m = this.live(h.id);
    const id = `fs_${randomBytes(6).toString('hex')}`;
    const d = join(this.o.stateDir, 'snapshots', id);
    mkdirSync(d);
    cpSync(h.workdir, join(d, 'root'), { recursive: true });
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ id, name, runId: m.runId }));
    return { provider: this.id, id, name, runId: m.runId };
  }
  async restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    const h = this.make(spec);
    cpSync(join(this.o.stateDir, 'snapshots', ref.id, 'root'), h.workdir, { recursive: true });
    return h;
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    if (/^fs_[0-9a-f]+$/.test(ref.id)) rmSync(join(this.o.stateDir, 'snapshots', ref.id), { recursive: true, force: true });
  }

  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    this.calls.push('destroy');
    if ((this.f.destroyLies ?? 0) > 0) {
      this.f.destroyLies = (this.f.destroyLies as number) - 1;
      return;
    }
    if (!/^fk_[0-9a-f]+$/.test(ref.id)) return;
    for (const p of this.pids(ref.id)) kill(p, 'SIGKILL');
    rmSync(this.dir(ref.id), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  async listOwned(runId: string): Promise<ResourceRef[]> {
    return this.f.unlistable ? [] : this.reallyThere(runId);
  }
  /** What exists, whatever `listOwned` admits. For tests. */
  reallyThere(runId: string): ResourceRef[] {
    const boxes = this.all().map((m): ResourceRef => ({ provider: this.id, kind: 'sandbox', id: m.id, name: m.name, runId: m.runId }));
    const snaps = readdirSync(join(this.o.stateDir, 'snapshots')).map((d): ResourceRef => {
      const m = JSON.parse(readFileSync(join(this.o.stateDir, 'snapshots', d, 'meta.json'), 'utf8')) as Meta;
      return { provider: this.id, kind: 'snapshot', id: m.id, name: m.name, runId: m.runId };
    });
    return [...boxes, ...snaps].filter((r) => r.runId === runId && ownedBy(runId, r.name));
  }

  async close(): Promise<void> {
    this.server?.close();
    this.server = null;
  }
}

function kill(pid: number, sig: NodeJS.Signals): void {
  if (pid === 0) return;
  try {
    process.kill(pid, sig);
  } catch {
    // Already gone.
  }
}

