import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { now, sleep } from '../../core/clock.ts';
import { HarnessError, ProviderError, providerCall, QuotaError, TimeoutError } from '../../core/errors.ts';
import { ownedBy } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';

const sh = promisify(execFile);
const AGENT_PORT = 52;

export interface FirecrackerOptions {
  /** Holds VMs and snapshots. Put it on the disk you want to test. */
  stateDir: string;
  /** Holds firecracker, vmlinux, rootfs.ext4 and scratch.ext4 from `pnpm metal setup`. */
  assetsDir: string;
  version: string;
  network: boolean;
  /** Tests replace the binary and the guest's paths. */
  binary?: string[];
  workdir?: (name: string) => string;
}

interface Meta {
  name: string;
  runId: string;
  slot: number | null;
  size: Size;
  expiresAt: number;
  /** Counts pauses, because a resumed VM still maps the memory file it came from. */
  pauses: number;
}

interface AgentReply {
  ok: boolean;
  error?: string;
  exit: number;
  timed_out?: boolean;
  stdout?: string;
  stderr?: string;
  size?: number;
}

/**
 * Firecracker microVMs on the machine this runs on. UNVERIFIED until it has booted a real VM.
 *
 * Each VM has its own folder and runs with it as working directory. Every path in a snapshot is therefore
 * relative, and a copy can be restored in another folder. The root disk is shared and read-only; writes go
 * to a sparse disk per VM. Pause writes memory to disk and ends the process, so a paused VM uses no RAM,
 * like a hosted pause.
 */
export class FirecrackerProvider implements SandboxProvider {
  readonly id = 'firecracker';
  readonly sdkVersion: string;
  readonly envVars = [] as const;
  readonly retryPolicy = 'None. The harness starts the VM process itself.';
  private readonly o: FirecrackerOptions;
  private readonly vms: string;
  private readonly snaps: string;
  private readonly slots: string;

  constructor(o: FirecrackerOptions) {
    this.o = o;
    this.sdkVersion = `firecracker@${o.version}`;
    this.vms = join(o.stateDir, 'vms');
    this.snaps = join(o.stateDir, 'snapshots');
    this.slots = join(o.stateDir, 'slots');
    for (const d of [this.vms, this.snaps, this.slots]) mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'no', exposePort: 'no', customImage: 'yes', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    const f = join(this.o.assetsDir, 'image.json');
    const disk = existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as { scratch_gib: number }).scratch_gib : 10;
    return { ...s, diskGiB: disk };
  }
  async checkAuth(): Promise<void> {
    for (const f of ['vmlinux', 'rootfs.ext4', 'scratch.ext4']) if (!existsSync(join(this.o.assetsDir, f))) throw new HarnessError(`${f} is missing. Run: pnpm metal setup`);
  }

  private dir(name: string): string {
    if (!/^yaasb-[a-z0-9-]+$/.test(name)) throw new HarnessError(`Refusing odd VM name ${JSON.stringify(name)}`);
    return join(this.vms, name);
  }
  private meta(name: string): Meta {
    return JSON.parse(readFileSync(join(this.dir(name), 'meta.json'), 'utf8')) as Meta;
  }
  private save(m: Meta): void {
    const f = join(this.dir(m.name), 'meta.json');
    writeFileSync(f + '.tmp', JSON.stringify(m));
    renameSync(f + '.tmp', f);
  }

  /** Processes whose working directory is this VM's folder. Safe against reused PIDs. */
  private pids(name: string): number[] {
    const d = this.dir(name);
    return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number).filter((pid) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`) === d;
      } catch {
        return false;
      }
    });
  }
  private async kill(name: string): Promise<void> {
    const t0 = now();
    for (let p = this.pids(name); p.length > 0; p = this.pids(name)) {
      for (const pid of p) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      if (now() - t0 > 10_000) throw new ProviderError(`VM ${name} did not die`);
      await sleep(5);
    }
  }

  // Network: one /30 per VM out of 172.30.0.0/16.
  private takeSlot(name: string): number {
    for (let i = 0; i < 16_384; i++) {
      try {
        const fd = openSync(join(this.slots, String(i)), 'wx');
        writeFileSync(fd, name);
        closeSync(fd);
        return i;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    throw new QuotaError('All 16,384 network slots are in use');
  }
  private ips(slot: number): { host: string; guest: string } {
    const b = slot * 4;
    const at = (n: number): string => `172.30.${n >> 8}.${n & 255}`;
    return { host: at(b + 1), guest: at(b + 2) };
  }
  private async tapUp(slot: number): Promise<void> {
    const t = `yaasb${slot}`;
    await sh('ip', ['tuntap', 'add', 'dev', t, 'mode', 'tap']);
    await sh('ip', ['addr', 'add', `${this.ips(slot).host}/30`, 'dev', t]);
    await sh('ip', ['link', 'set', t, 'up']);
  }

  private async newDir(spec: SandboxSpec, scratch: string): Promise<Meta> {
    const d = this.dir(spec.name);
    mkdirSync(d, { mode: 0o700 });
    const m: Meta = { name: spec.name, runId: spec.runId, slot: null, size: spec.size, expiresAt: Date.now() + spec.ttlSeconds * 1000, pauses: 0 };
    // Saved first, so a crash from here on still leaves something the reaper can recognize.
    this.save(m);
    spec.onId?.(spec.name);
    if (this.o.network) {
      m.slot = this.takeSlot(spec.name);
      this.save(m);
      await this.tapUp(m.slot);
    }
    await sh('cp', ['--sparse=always', '--reflink=auto', scratch, join(d, 'scratch.ext4')]);
    return m;
  }

  /** Starts the VM process. `timeout` ends it even if the harness dies. */
  private start(m: Meta, args: string[]): { died: () => string | null } {
    const d = this.dir(m.name);
    for (const f of ['v.sock', 'fc.sock']) rmSync(join(d, f), { force: true });
    const left = Math.max(1, Math.ceil((m.expiresAt - Date.now()) / 1000));
    const log = openSync(join(d, 'fc.log'), 'a', 0o600);
    const bin = this.o.binary ?? [join(this.o.assetsDir, 'firecracker')];
    const p = spawn('timeout', ['-s', 'KILL', String(left), ...bin, '--api-sock', 'fc.sock', ...args], { cwd: d, detached: true, stdio: ['ignore', log, log] });
    closeSync(log);
    let dead: string | null = null;
    p.on('error', (e) => (dead = e.message));
    p.on('exit', (c, s) => (dead = `exit ${c ?? s}: ${readFileSyncSafe(join(d, 'fc.log')).slice(-400)}`));
    p.unref();
    return { died: () => dead };
  }

  private api(name: string, method: string, path: string, body: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      const json = JSON.stringify(body);
      const r = request({ socketPath: join(this.dir(name), 'fc.sock'), method, path, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json), Accept: 'application/json' } }, (a) => {
        let s = '';
        a.setEncoding('utf8').on('data', (x: string) => (s += x)).on('end', () => {
          if ((a.statusCode ?? 500) < 300) resolve();
          else reject(new ProviderError(`Firecracker ${method} ${path}: HTTP ${a.statusCode} ${s.slice(0, 300)}`, { httpStatus: a.statusCode ?? null }));
        });
      });
      r.on('error', reject);
      r.end(json);
    });
  }

  private apiUp(name: string): Promise<boolean> {
    return new Promise((resolve) => {
      const s = connect(join(this.dir(name), 'fc.sock'));
      const done = (v: boolean): void => {
        s.destroy();
        resolve(v);
      };
      s.once('connect', () => done(true));
      s.once('error', () => done(false));
    });
  }

  /** Opens a vsock connection to the agent through Firecracker's unix socket. */
  private dial(name: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const s = connect(join(this.dir(name), 'v.sock'));
      let head = Buffer.alloc(0);
      const fail = (e: Error): void => {
        s.destroy();
        reject(e);
      };
      s.once('error', fail);
      s.once('close', () => fail(new Error('the VM closed the connection')));
      s.once('connect', () => s.write(`CONNECT ${AGENT_PORT}\n`));
      const onData = (b: Buffer): void => {
        head = Buffer.concat([head, b]);
        const i = head.indexOf(10);
        if (i < 0) return;
        s.off('data', onData);
        s.removeAllListeners('error');
        s.removeAllListeners('close');
        if (!head.subarray(0, i).toString().startsWith('OK ')) return fail(new Error(`bad vsock answer ${head.subarray(0, i).toString()}`));
        s.pause();
        if (head.length > i + 1) s.unshift(head.subarray(i + 1));
        resolve(s);
      };
      s.on('data', onData);
    });
  }

  private async call(name: string, req: object, body: Uint8Array | null, limitMs: number): Promise<{ reply: AgentReply; data: Buffer }> {
    const s = await this.dial(name);
    return new Promise((resolve, reject) => {
      const parts: Buffer[] = [];
      const t = setTimeout(() => {
        s.destroy();
        reject(new TimeoutError(`no answer from the guest in ${limitMs} ms`));
      }, limitMs);
      const end = (): void => {
        clearTimeout(t);
        const all = Buffer.concat(parts);
        const i = all.indexOf(10);
        if (i < 0) return reject(new ProviderError('the guest closed the connection without an answer'));
        resolve({ reply: JSON.parse(all.subarray(0, i).toString('utf8')) as AgentReply, data: all.subarray(i + 1) });
      };
      s.on('data', (b: Buffer) => parts.push(b));
      s.once('end', end);
      s.once('error', (e) => {
        clearTimeout(t);
        reject(new ProviderError(`vsock: ${e.message}`, { cause: e }));
      });
      s.write(JSON.stringify(req) + '\n');
      if (body) s.write(body);
      s.resume();
    });
  }

  private async waitAgent(m: Meta, proc: { died: () => string | null }, limitMs = 60_000): Promise<void> {
    const t0 = now();
    for (;;) {
      const d = proc.died();
      if (d) throw new ProviderError(`Firecracker ended: ${d}`);
      try {
        const r = await this.call(m.name, { op: 'ping' }, null, 1_000);
        if (r.reply.ok) return;
      } catch {
        // Not up yet.
      }
      if (now() - t0 > limitMs) throw new TimeoutError(`The guest agent did not answer in ${limitMs} ms. Set YAASB_FC_DEBUG=1 and read ${join(this.dir(m.name), 'fc.log')}`);
      await sleep(2);
    }
  }

  private handle(m: Meta): SandboxHandle {
    return { provider: this.id, id: m.name, name: m.name, workdir: this.o.workdir?.(m.name) ?? '/work', documentedSize: m.size, raw: null };
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    await this.checkAuth();
    // Refuse rather than let the host swap, which would spoil every other VM's result.
    const committed = readdirSync(this.vms).filter((n) => this.pids(n).length > 0).reduce((a, n) => a + this.meta(n).size.memGiB, 0);
    if (committed + spec.size.memGiB > totalmem() / 2 ** 30) throw new QuotaError(`${committed} GiB of VM memory is in use; no room for ${spec.size.memGiB} GiB more`);
    return providerCall('create', async () => {
      const m = await this.newDir(spec, join(this.o.assetsDir, 'scratch.ext4'));
      const debug = process.env['YAASB_FC_DEBUG'] === '1';
      const args = [debug ? 'console=ttyS0' : '8250.nr_uarts=0 quiet loglevel=1', 'reboot=k panic=1 init=/sbin/yaasb-init'];
      if (m.slot !== null) args.push(`yaasb.ip=${this.ips(m.slot).guest}/30,${this.ips(m.slot).host}`);
      const cfg = {
        'boot-source': { kernel_image_path: join(this.o.assetsDir, 'vmlinux'), boot_args: args.join(' ') },
        drives: [
          { drive_id: 'rootfs', path_on_host: join(this.o.assetsDir, 'rootfs.ext4'), is_root_device: true, is_read_only: true },
          { drive_id: 'scratch', path_on_host: 'scratch.ext4', is_root_device: false, is_read_only: false },
        ],
        'machine-config': { vcpu_count: spec.size.vcpus, mem_size_mib: spec.size.memGiB * 1024 },
        vsock: { guest_cid: 3, uds_path: 'v.sock' },
        ...(m.slot === null ? {} : { 'network-interfaces': [{ iface_id: 'eth0', guest_mac: '06:00:AC:1E:00:02', host_dev_name: `yaasb${m.slot}` }] }),
      };
      writeFileSync(join(this.dir(m.name), 'vm.json'), JSON.stringify(cfg));
      await this.waitAgent(m, this.start(m, ['--config-file', 'vm.json']));
      return this.handle(m);
    });
  }

  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    return providerCall('exec', async () => {
      const { reply: r } = await this.call(h.name, { op: 'exec', cmd: c.cmd, cwd: c.cwd ?? h.workdir, env: c.env ?? {}, timeout_ms: Math.ceil(c.timeoutMs) }, null, c.timeoutMs + 10_000);
      if (!r.ok) throw new ProviderError(`guest: ${r.error ?? 'unknown error'}`);
      if (r.timed_out) throw new TimeoutError(`command exceeded ${c.timeoutMs} ms`);
      const text = (x?: string): string => Buffer.from(x ?? '', 'base64').toString('utf8');
      return { exitCode: r.exit, stdout: text(r.stdout), stderr: text(r.stderr) };
    });
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', async () => {
      const { reply: r } = await this.call(h.name, { op: 'put', path, size: data.length }, data, 300_000);
      if (!r.ok) throw new ProviderError(`guest: ${r.error ?? 'unknown error'}`);
    });
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', async () => {
      const { reply: r, data } = await this.call(h.name, { op: 'get', path }, null, 300_000);
      if (!r.ok) throw new ProviderError(`guest: ${r.error ?? 'unknown error'}`, { code: 'not_found' });
      if (data.length !== r.size) throw new ProviderError(`short read: ${data.length} of ${r.size} bytes`);
      return data;
    });
  }

  async pause(h: SandboxHandle): Promise<PauseRef> {
    return providerCall('pause', async () => {
      const m = this.meta(h.name);
      m.pauses++;
      const n = m.pauses;
      await this.api(m.name, 'PATCH', '/vm', { state: 'Paused' });
      await this.api(m.name, 'PUT', '/snapshot/create', { snapshot_type: 'Full', snapshot_path: `state.${n}`, mem_file_path: `mem.${n}` });
      await this.kill(m.name);
      for (const f of [`mem.${n - 1}`, `state.${n - 1}`]) rmSync(join(this.dir(m.name), f), { force: true });
      this.save(m);
      return { provider: this.id, id: h.id, name: h.name, handle: h };
    });
  }
  /** `mem` must stay on disk for as long as the VM runs, because pages are read from it on demand. */
  private async load(m: Meta, state: string, mem: string, tap: number | null): Promise<void> {
    const p = this.start(m, []);
    const t0 = now();
    // The socket file appears a moment before it accepts connections, so connect rather than look for it.
    while (!(await this.apiUp(m.name))) {
      const d = p.died();
      if (d) throw new ProviderError(`Firecracker ended: ${d}`);
      if (now() - t0 > 10_000) throw new TimeoutError('Firecracker did not open its API socket');
      await sleep(1);
    }
    await this.api(m.name, 'PUT', '/snapshot/load', {
      snapshot_path: state, mem_backend: { backend_type: 'File', backend_path: mem }, resume_vm: true,
      ...(tap === null ? {} : { network_overrides: [{ iface_id: 'eth0', host_dev_name: `yaasb${tap}` }] }),
    });
    await this.waitAgent(m, p);
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    return providerCall('resume', async () => {
      const m = this.meta(ref.name);
      await this.load(m, `state.${m.pauses}`, `mem.${m.pauses}`, null);
      return ref.handle;
    });
  }

  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    return providerCall('snapshot', async () => {
      const m = this.meta(h.name);
      this.dir(name);
      const d = join(this.snaps, name);
      mkdirSync(d, { mode: 0o700 });
      writeFileSync(join(d, 'meta.json'), JSON.stringify({ name, runId: m.runId, network: m.slot !== null }));
      await this.api(m.name, 'PATCH', '/vm', { state: 'Paused' });
      try {
        await this.api(m.name, 'PUT', '/snapshot/create', { snapshot_type: 'Full', snapshot_path: join(d, 'state'), mem_file_path: join(d, 'mem') });
        await sh('cp', ['--sparse=always', '--reflink=auto', join(this.dir(m.name), 'scratch.ext4'), join(d, 'scratch.ext4')]);
      } finally {
        await this.api(m.name, 'PATCH', '/vm', { state: 'Resumed' });
      }
      await this.waitAgent(m, { died: () => null });
      return { provider: this.id, id: name, name, runId: m.runId };
    });
  }
  async restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return providerCall('restore', async () => {
      const d = join(this.snaps, ref.name);
      const m = await this.newDir(spec, join(d, 'scratch.ext4'));
      for (const f of ['state', 'mem']) linkSync(join(d, f), join(this.dir(m.name), f));
      await this.load(m, 'state', 'mem', m.slot);
      const h = this.handle(m);
      if (m.slot !== null) {
        // The copy woke up with the original's address.
        const ip = this.ips(m.slot);
        const r = await this.exec(h, { cmd: `ip addr flush dev eth0 && ip addr add ${ip.guest}/30 dev eth0 && ip route replace default via ${ip.host}`, cwd: '/', timeoutMs: 10_000 });
        if (r.exitCode !== 0) throw new ProviderError(`could not renumber the copy: ${r.stderr.slice(0, 200)}`);
      }
      return h;
    });
  }

  async destroy(ref: Pick<ResourceRef, 'name'>): Promise<void> {
    const d = this.dir(ref.name);
    if (!existsSync(d)) return;
    await this.kill(ref.name);
    let slot: number | null = null;
    try {
      slot = this.meta(ref.name).slot;
    } catch {
      // Died before the file was written, so it never took a slot.
    }
    if (slot !== null) {
      await sh('ip', ['link', 'del', `yaasb${slot}`]).catch(() => undefined);
      rmSync(join(this.slots, String(slot)), { force: true });
    }
    rmSync(d, { recursive: true, force: true });
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'name'>): Promise<void> {
    this.dir(ref.name);
    rmSync(join(this.snaps, ref.name), { recursive: true, force: true });
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    const as = (dir: string, kind: ResourceRef['kind']): ResourceRef[] => readdirSync(dir).filter((n) => ownedBy(runId, n)).map((name) => ({ provider: this.id, kind, id: name, name, runId }));
    return [...as(this.vms, 'sandbox'), ...as(this.snaps, 'snapshot')];
  }
}

function readFileSyncSafe(p: string): string {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/** How many VMs of this size fit without overcommitting memory, keeping some for the host. */
export function capacity(size: Size, host: { memGiB: number; threads: number }, cpuOvercommit: number, reserveGiB = 2): number {
  return Math.max(0, Math.min(Math.floor((host.memGiB - reserveGiB) / size.memGiB), Math.floor((host.threads * cpuOvercommit) / size.vcpus)));
}

export interface HostFacts {
  cpu: string;
  threads: number;
  memGiB: number;
  kernel: string;
  arch: string;
  /** True when this "bare metal" is itself a virtual machine. */
  virtualized: boolean | null;
  kvm: boolean;
  free_disk_gib: number;
}
export function hostFacts(dir: string): HostFacts {
  const info = readFileSyncSafe('/proc/cpuinfo');
  const fs = statfsSync(dir);
  let kvm = false;
  try {
    closeSync(openSync('/dev/kvm', 'r+'));
    kvm = true;
  } catch {
    // Missing or no access.
  }
  return {
    cpu: cpus()[0]?.model ?? 'unknown', threads: cpus().length, memGiB: totalmem() / 2 ** 30, kernel: readFileSyncSafe('/proc/sys/kernel/osrelease').trim(), arch: process.arch,
    virtualized: process.arch === 'x64' ? /^flags\s*:.*\bhypervisor\b/m.test(info) : null, kvm, free_disk_gib: (fs.bavail * fs.bsize) / 2 ** 30,
  };
}
