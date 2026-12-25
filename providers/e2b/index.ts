import { CommandExitError, Sandbox, type ConnectionOpts } from 'e2b';
import { providerCall, TimeoutError } from '../../core/errors.ts';
import { ownedBy, PROJECT } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { gone, needEnv } from '../common.ts';

/** UNVERIFIED: written from the e2b 2.68.0 SDK source. Never run live. */
export class E2BProvider implements SandboxProvider {
  readonly id = 'e2b';
  readonly sdkVersion = 'e2b@2.68.0';
  readonly envVars = ['E2B_API_KEY'] as const;
  readonly apiHost = 'api.e2b.app';
  readonly retryPolicy = 'Off for control-plane calls (retries: 0). The SDK default is 3.';

  private conn(): ConnectionOpts {
    return { apiKey: needEnv('E2B_API_KEY'), retries: 0 };
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'yes', exposePort: 'yes', customImage: 'yes', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    // Disk is fixed by plan: 10 GiB on Hobby, 20 GiB on Pro.
    return { vcpus: s.vcpus, memGiB: s.memGiB, diskGiB: 10 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('list', () => Sandbox.list({ ...this.conn(), limit: 1 }).nextItems());
  }
  private wrap(s: Sandbox, name: string, size: Size): SandboxHandle {
    return { provider: this.id, id: s.sandboxId, name, workdir: '/home/user', documentedSize: size, raw: s };
  }
  private box(h: SandboxHandle): Sandbox {
    return h.raw as Sandbox;
  }
  private async start(template: string, spec: SandboxSpec): Promise<SandboxHandle> {
    const s = await providerCall('create', () =>
      Sandbox.create(template, {
        ...this.conn(), timeoutMs: spec.ttlSeconds * 1000, cpuCount: spec.size.vcpus, memoryMB: spec.size.memGiB * 1024,
        metadata: { project: PROJECT, run: spec.runId, name: spec.name }, lifecycle: { onTimeout: 'kill' },
      }),
    );
    return this.wrap(s, spec.name, spec.size);
  }
  create(spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec.image ?? 'base', spec);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    return providerCall('exec', async () => {
      try {
        const r = await this.box(h).commands.run(c.cmd, { cwd: c.cwd ?? h.workdir, timeoutMs: c.timeoutMs, ...(c.env ? { envs: c.env } : {}) });
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      } catch (e) {
        // The SDK throws on a non-zero exit. For us that is a normal result.
        if (e instanceof CommandExitError) return { exitCode: e.exitCode, stdout: String(e.stdout), stderr: String(e.stderr) };
        if (e instanceof Error && e.name === 'TimeoutError') throw new TimeoutError(`command: ${e.message}`);
        throw e;
      }
    });
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.box(h).files.write(path, new Uint8Array(data).buffer));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', () => this.box(h).files.read(path, { format: 'bytes' }));
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('pause', () => this.box(h).pause({ keepMemory: true }));
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    const s = await providerCall('resume', () => Sandbox.connect(ref.id, { ...this.conn(), timeoutMs: 3_600_000 }));
    return this.wrap(s, ref.name, ref.handle.documentedSize);
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    const s = await providerCall('snapshot', () => this.box(h).createSnapshot({ name }));
    return { provider: this.id, id: s.snapshotId, name, runId: name.split('-')[1] ?? '' };
  }
  restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(ref.id, spec);
  }
  async exposePort(h: SandboxHandle, port: number): Promise<string> {
    return `https://${this.box(h).getHost(port)}`;
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', () => Sandbox.kill(ref.id, this.conn()));
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => Sandbox.deleteSnapshot(ref.id, this.conn()));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    return providerCall('list', async () => {
      const out: ResourceRef[] = [];
      const boxes = Sandbox.list({ ...this.conn(), query: { metadata: { run: runId }, state: ['running', 'paused'] } });
      while (boxes.hasNext) for (const s of await boxes.nextItems()) out.push({ provider: this.id, kind: 'sandbox', id: s.sandboxId, name: s.metadata['name'] ?? '', runId });
      const snaps = Sandbox.listSnapshots(this.conn());
      while (snaps.hasNext) {
        for (const s of await snaps.nextItems()) {
          // Names may come back with a team prefix or a tag.
          const name = s.names.map((n) => (n.split('/').at(-1) ?? '').split(':')[0] ?? '').find((n) => ownedBy(runId, n));
          if (name) out.push({ provider: this.id, kind: 'snapshot', id: s.snapshotId, name, runId });
        }
      }
      return out.filter((r) => ownedBy(runId, r.name));
    });
  }
}
