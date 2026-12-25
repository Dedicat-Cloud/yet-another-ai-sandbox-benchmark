import { Sandbox, Snapshot } from '@superserve/sdk';
import { ProviderError, providerCall } from '../../core/errors.ts';
import { ownedBy, PROJECT } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { gone, needEnv } from '../common.ts';

/**
 * UNVERIFIED: written from the @superserve/sdk 0.15.0 source. Never run live.
 *
 * Snapshots are listed per sandbox, so cleanup of those uses our ledger.
 */
export class SuperserveProvider implements SandboxProvider {
  readonly id = 'superserve';
  readonly sdkVersion = '@superserve/sdk@0.15.0';
  readonly envVars = ['SUPERSERVE_API_KEY'] as const;
  readonly apiHost = 'api.superserve.ai';
  readonly retryPolicy = 'The SDK retries GET and DELETE only. Create and exec are sent once.';
  readonly unlistable = new Set(['snapshot'] as const);

  private conn() {
    return { apiKey: needEnv('SUPERSERVE_API_KEY') };
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'unknown', exposePort: 'yes', customImage: 'yes', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    return { vcpus: s.vcpus, memGiB: s.memGiB, diskGiB: 8 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('list', () => Sandbox.list({ ...this.conn(), limit: 1 }));
  }
  private box(h: SandboxHandle): Sandbox {
    return h.raw as Sandbox;
  }
  /** `superserve/base` is 2 vCPU / 4 GiB / 8 GiB. Other sizes need a template that allows a size range. */
  private source(spec: SandboxSpec) {
    const base = spec.size.vcpus === 2 && spec.size.memGiB === 4;
    return { fromTemplate: spec.image ?? 'superserve/base', ...(base ? {} : { vcpu: spec.size.vcpus, memoryMib: spec.size.memGiB * 1024 }) };
  }
  private async start(spec: SandboxSpec, fromSnapshot?: string): Promise<SandboxHandle> {
    const b = await providerCall('create', () =>
      Sandbox.create({
        ...this.conn(), name: spec.name, metadata: { project: PROJECT, run: spec.runId },
        // The timeout pauses. Auto-delete then removes it, but only after a pause longer than any test makes.
        timeoutSeconds: spec.ttlSeconds, autoDeleteSeconds: spec.ttlSeconds,
        ...(fromSnapshot ? { fromSnapshot } : this.source(spec)),
      }),
    );
    return { provider: this.id, id: b.id, name: spec.name, workdir: '/tmp', documentedSize: spec.size, raw: b };
  }
  create(spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    const r = await providerCall('exec', () => this.box(h).commands.run(c.cmd, { cwd: c.cwd ?? h.workdir, timeoutMs: c.timeoutMs, ...(c.env ? { env: c.env } : {}) }));
    if (r.truncated) throw new ProviderError('Superserve truncated the command output');
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.box(h).files.write(path, new Uint8Array(data)));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', () => this.box(h).files.read(path));
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('pause', () => this.box(h).pause({ wait: true, pollIntervalMs: 200 }));
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await providerCall('resume', () => this.box(ref.handle).resume({ pollIntervalMs: 200 }));
    return ref.handle;
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    const s = await providerCall('snapshot', () => this.box(h).snapshot({ name, wait: true }));
    return { provider: this.id, id: s.id, name, runId: name.split('-')[1] ?? '' };
  }
  restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, ref.id);
  }
  async exposePort(h: SandboxHandle, port: number): Promise<string> {
    return providerCall('publish port', async () => {
      await this.box(h).publishPreviewPort(port);
      return this.box(h).getPreviewUrl(port);
    });
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', () => Sandbox.killById(ref.id, this.conn()));
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => Snapshot.deleteById(ref.id, this.conn()));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    const all = await providerCall('list', () => Sandbox.list({ ...this.conn(), metadata: { run: runId } }));
    return all.filter((s) => s.status !== 'deleted').map((s): ResourceRef => ({ provider: this.id, kind: 'sandbox', id: s.id, name: s.name, runId })).filter((r) => ownedBy(runId, r.name));
  }
}
