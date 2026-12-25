import { Daytona, type DaytonaV2Client } from '@daytona/sdk';
import { ProviderError, providerCall, TimeoutError } from '../../core/errors.ts';
import { ownedBy, PROJECT, resourcePrefix } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { gone, needEnv, seconds } from '../common.ts';

type Box = Awaited<ReturnType<DaytonaV2Client['create']>>;

/** UNVERIFIED: written from the @daytona/sdk 2.19.0 source (v2 client). Never run live. */
export class DaytonaProvider implements SandboxProvider {
  readonly id = 'daytona';
  readonly sdkVersion = '@daytona/sdk@2.19.0';
  readonly envVars = ['DAYTONA_API_KEY'] as const;
  readonly apiHost = 'api.daytona.com';
  readonly retryPolicy = 'The v2 SDK retries some reads and capacity errors on its own and has no switch for it. Suspected repeats are counted per attempt.';
  private root: Daytona | null = null;

  private get api(): DaytonaV2Client {
    this.root ??= new Daytona({ apiKey: needEnv('DAYTONA_API_KEY') });
    return this.root.v2;
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'yes', exposePort: 'yes', customImage: 'yes', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    return { ...s, diskGiB: s.diskGiB ?? 10 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('current key', () => this.api.currentApiKey());
  }
  private wrap(b: Box, name: string, size: Size): SandboxHandle {
    return {
      provider: this.id, id: b.id, name, workdir: '/tmp/yaasb', raw: b,
      documentedSize: { vcpus: b.cpu ?? size.vcpus, memGiB: b.memoryMib ? b.memoryMib / 1024 : size.memGiB, diskGiB: b.diskMib ? b.diskMib / 1024 : size.diskGiB },
    };
  }
  private box(h: SandboxHandle): Box {
    return h.raw as Box;
  }
  private base(spec: SandboxSpec) {
    return {
      name: spec.name, labels: { project: PROJECT, run: spec.runId }, idempotencyKey: spec.name,
      lifecyclePolicy: { timeoutSeconds: spec.ttlSeconds, onTimeout: 'delete' as const },
    };
  }
  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    // Pause needs a persistent sandbox.
    const o = { ...this.base(spec), persistent: true, resources: { cpu: spec.size.vcpus, memoryMib: spec.size.memGiB * 1024, diskMib: (spec.size.diskGiB ?? 10) * 1024 } };
    const b = await providerCall('create', () => (spec.image ? this.api.create(spec.image, o) : this.api.create(o)));
    spec.onId?.(b.id);
    return this.ready(this.wrap(b, spec.name, spec.size));
  }
  private async ready(h: SandboxHandle): Promise<SandboxHandle> {
    await providerCall('mkdir', () => this.box(h).fs.mkdir(h.workdir));
    return h;
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    const r = await providerCall('exec', () =>
      this.box(h).exec({ argv: ['sh', '-c', c.cmd] }, { cwd: c.cwd ?? h.workdir, executionTimeoutSeconds: seconds(c.timeoutMs), timeoutSeconds: seconds(c.timeoutMs) + 5, ...(c.env ? { env: c.env } : {}) }),
    );
    if (r.exitCode === undefined) {
      if (/time/i.test(r.reason)) throw new TimeoutError(`command ended: ${r.reason}`);
      throw new ProviderError(`command ended without an exit code: ${r.reason}`);
    }
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.box(h).fs.writeBytes(path, data));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', () => this.box(h).fs.readBytes(path));
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('pause', () => this.box(h).pause());
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await providerCall('resume', () => this.box(ref.handle).resume());
    return ref.handle;
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    const s = await providerCall('snapshot', () => this.box(h).createSnapshot(name));
    return { provider: this.id, id: s.id, name, runId: name.split('-')[1] ?? '' };
  }
  async restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    const b = await providerCall('restore', () => this.api.createFromSnapshot(ref.id, this.base(spec)));
    spec.onId?.(b.id);
    return this.ready(this.wrap(b, spec.name, spec.size));
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', () => this.api.delete(ref.id));
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => this.api.snapshots.delete(ref.id));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    return providerCall('list', async () => {
      const out: ResourceRef[] = [];
      for await (const b of this.api.searchIter({ namePrefix: resourcePrefix(runId) })) {
        if (b.state !== 'destroyed' && b.state !== 'destroying') out.push({ provider: this.id, kind: 'sandbox', id: b.id, name: b.name ?? '', runId });
      }
      for await (const s of this.api.snapshots.iter()) out.push({ provider: this.id, kind: 'snapshot', id: s.id, name: s.name, runId });
      return out.filter((r) => ownedBy(runId, r.name));
    });
  }
  async close(): Promise<void> {
    await this.root?.close();
    this.root = null;
  }
}
