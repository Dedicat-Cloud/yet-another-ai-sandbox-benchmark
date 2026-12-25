import { Freestyle, type Vm } from 'freestyle';
import { ProviderError, providerCall } from '../../core/errors.ts';
import { shq } from '../../core/session.ts';
import { ownedBy, PROJECT } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { gone, needEnv, pollUntil } from '../common.ts';

/** UNVERIFIED: written from the freestyle 0.2.26 SDK source. Never run live. */
export class FreestyleProvider implements SandboxProvider {
  readonly id = 'freestyle';
  readonly sdkVersion = 'freestyle@0.2.26';
  readonly envVars = ['FREESTYLE_API_KEY'] as const;
  readonly apiHost = 'api.freestyle.sh';
  readonly retryPolicy = 'The SDK retries file upload chunks (set to 1 attempt here) and resumes long command polls. Create is sent once.';
  private client: Freestyle | null = null;

  private get api(): Freestyle {
    this.client ??= new Freestyle({ apiKey: needEnv('FREESTYLE_API_KEY') });
    return this.client;
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'unknown', exposePort: 'unknown', customImage: 'unknown', labels: 'yes' };
  }
  resolveSize(): Size {
    // Size comes from the snapshot a VM boots from and can only grow, so the default VM is the closest larger size.
    return { vcpus: 4, memGiB: 8, diskGiB: 32 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('list', () => this.api.vms.list({ limit: 1 }));
  }
  private vm(h: SandboxHandle): Vm {
    return h.raw as Vm;
  }
  private async start(spec: SandboxSpec, snapshotId?: string): Promise<SandboxHandle> {
    const { vm, vmId } = await providerCall('create', () =>
      this.api.vms.create({
        slug: spec.name, metadata: { project: PROJECT, run: spec.runId }, ttlSeconds: spec.ttlSeconds, ...(snapshotId ? { snapshotId } : {}),
        // A VM has no network by default. Allow outbound only.
        firewall: { rules: [{ action: 'allow', source: {}, destination: { public: true } }] },
      }),
    );
    spec.onId?.(vmId);
    await this.waitRunning(vm);
    return { provider: this.id, id: vmId, name: spec.name, workdir: '/tmp', documentedSize: spec.size, raw: vm };
  }
  private async waitRunning(vm: Vm): Promise<void> {
    await providerCall('ready', () => pollUntil('ready', 300_000, async () => ((await vm.data()).state === 'running' ? true : undefined)));
  }
  create(spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, spec.image ?? undefined);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    // The API has no working-directory option.
    const command = `cd ${shq(c.cwd ?? h.workdir)} && { ${c.cmd}\n}`;
    const r = await providerCall('exec', () => this.vm(h).exec({ command, timeoutMs: c.timeoutMs, ...(c.env ? { env: c.env } : {}) }));
    if (r.statusCode === null || r.statusCode === undefined) throw new ProviderError('Freestyle returned no exit code');
    return { exitCode: r.statusCode, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.vm(h).fs.writeFile(path, data, { maxAttempts: 1 }));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', () => this.vm(h).fs.readFile(path));
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('pause', async () => {
      await this.vm(h).pause();
      await pollUntil('pause', 300_000, async () => ((await this.vm(h).data()).state === 'paused' ? true : undefined));
    });
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await providerCall('resume', () => this.vm(ref.handle).start());
    await this.waitRunning(this.vm(ref.handle));
    return ref.handle;
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    // Deletes itself after a day in case cleanup fails.
    const s = await providerCall('snapshot', () => this.vm(h).snapshot({ slug: name, ttlSeconds: 86_400 }));
    return { provider: this.id, id: s.snapshotId, name, runId: name.split('-')[1] ?? '' };
  }
  restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, ref.id);
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', () => this.api.vms.delete(ref.id));
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => this.api.vms.snapshots.delete(ref.id));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    return providerCall('list', async () => {
      const out: ResourceRef[] = [];
      for (let offset = 0; ; offset += 100) {
        const p = await this.api.vms.list({ metadata: `run:${runId}`, limit: 100, offset });
        for (const v of p.vms) out.push({ provider: this.id, kind: 'sandbox', id: v.id, name: v.slug ?? '', runId });
        if (p.vms.length === 0 || offset + p.vms.length >= p.totalCount) break;
      }
      for (let offset = 0; ; offset += 100) {
        const p = await this.api.vms.snapshots.list({ limit: 100, offset });
        for (const s of p.snapshots) out.push({ provider: this.id, kind: 'snapshot', id: s.id, name: s.slug ?? '', runId });
        if (p.snapshots.length === 0 || offset + p.snapshots.length >= p.totalCount) break;
      }
      return out.filter((r) => ownedBy(runId, r.name));
    });
  }
}
