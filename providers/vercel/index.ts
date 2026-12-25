import { Sandbox, Snapshot } from '@vercel/sandbox';
import { ProviderError, providerCall } from '../../core/errors.ts';
import { ownedBy, PROJECT, resourcePrefix } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { gone, needEnv } from '../common.ts';

/**
 * UNVERIFIED: written from the @vercel/sandbox 5.4.1 SDK source. Never run live.
 *
 * Vercel has no memory pause. `pause` here stops a persistent sandbox, which saves its filesystem, and
 * `resume` starts a new session from it. Snapshots have no name field, so cleanup of those uses our ledger.
 */
export class VercelProvider implements SandboxProvider {
  readonly id = 'vercel';
  readonly sdkVersion = '@vercel/sandbox@5.4.1';
  readonly envVars = ['VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'] as const;
  readonly apiHost = 'api.vercel.com';
  readonly retryPolicy = 'The SDK retries some calls (2 retries, and waits on rate limits) and has no public switch. Suspected repeats are counted per attempt.';
  readonly unlistable = new Set(['snapshot'] as const);

  private creds() {
    return { token: needEnv('VERCEL_TOKEN'), teamId: needEnv('VERCEL_TEAM_ID'), projectId: needEnv('VERCEL_PROJECT_ID') };
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'no', snapshot: 'yes', fork: 'yes', exposePort: 'yes', customImage: 'yes', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    // Memory is fixed at 2 GB per vCPU, and vCPU counts are 1 or even.
    const need = Math.max(s.vcpus, Math.ceil(s.memGiB / 2));
    const vcpus = need <= 1 ? 1 : need + (need % 2);
    return { vcpus, memGiB: vcpus * 2, diskGiB: 64 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('list', () => Sandbox.list({ ...this.creds(), limit: 1 }));
  }
  private box(h: SandboxHandle): Sandbox {
    return h.raw as Sandbox;
  }
  private async start(spec: SandboxSpec, snapshotId?: string): Promise<SandboxHandle> {
    const base = { ...this.creds(), name: spec.name, timeout: spec.ttlSeconds * 1000, resources: { vcpus: spec.size.vcpus }, persistent: true, tags: { project: PROJECT, run: spec.runId } };
    const b = await providerCall('create', () => (snapshotId ? Sandbox.create({ ...base, source: { type: 'snapshot', snapshotId } }) : Sandbox.create({ ...base, ...(spec.image ? { image: spec.image } : {}) })));
    return { provider: this.id, id: b.name, name: spec.name, workdir: '/vercel/sandbox', documentedSize: spec.size, raw: b };
  }
  create(spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    return providerCall('exec', async () => {
      const r = await this.box(h).runCommand({ cmd: 'sh', args: ['-c', c.cmd], cwd: c.cwd ?? h.workdir, timeoutMs: c.timeoutMs, ...(c.env ? { env: c.env } : {}) });
      const [stdout, stderr] = await Promise.all([r.stdout(), r.stderr()]);
      return { exitCode: r.exitCode, stdout, stderr };
    });
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.box(h).writeFiles([{ path, content: Buffer.from(data) }]));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    const b = await providerCall('download', () => this.box(h).readFileToBuffer({ path }));
    if (!b) throw new ProviderError(`${path} not found`, { code: 'not_found' });
    return b;
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('stop', () => this.box(h).stop());
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    const b = await providerCall('resume', () => Sandbox.get({ ...this.creds(), name: ref.id, resume: true }));
    return { ...ref.handle, raw: b };
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    // Expires by itself after a day in case cleanup fails.
    const s = await providerCall('snapshot', () => this.box(h).snapshot({ expiration: 86_400_000 }));
    return { provider: this.id, id: s.snapshotId, name, runId: name.split('-')[1] ?? '' };
  }
  restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, ref.id);
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', async () => {
      const b = await Sandbox.get({ ...this.creds(), name: ref.id, resume: false });
      // A persistent sandbox leaves automatic snapshots behind, and those are billed.
      await b.delete({ deleteOrphanSnapshots: true });
    });
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', async () => (await Snapshot.get({ ...this.creds(), snapshotId: ref.id })).delete());
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    return providerCall('list', async () => {
      const out: ResourceRef[] = [];
      const pages = await Sandbox.list({ ...this.creds(), namePrefix: resourcePrefix(runId), sortBy: 'name' });
      for await (const s of pages) out.push({ provider: this.id, kind: 'sandbox', id: s.name, name: s.name, runId });
      return out.filter((r) => ownedBy(runId, r.name));
    });
  }
}
