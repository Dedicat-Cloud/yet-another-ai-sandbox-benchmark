import { type App, ModalClient, NotFoundError, type Sandbox } from 'modal';
import { providerCall, TimeoutError, UnsupportedError } from '../../core/errors.ts';
import { ownedBy, PROJECT } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { gone, needEnv } from '../common.ts';

/** Modal has no stock sandbox image, so its "stock" start uses this one. */
const STOCK_IMAGE = 'ubuntu:24.04';

/**
 * UNVERIFIED: written from the modal 0.12.1 SDK source. Never run live.
 *
 * Pause and resume are marked experimental in the SDK and need `experimentalPersistent`. Filesystem
 * snapshots become images, which cannot be listed by name, so cleanup of those uses our ledger.
 */
export class ModalProvider implements SandboxProvider {
  readonly id = 'modal';
  readonly sdkVersion = 'modal@0.12.1';
  readonly envVars = ['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET'] as const;
  readonly apiHost = 'api.modal.com';
  readonly retryPolicy = 'The SDK retries gRPC calls on its own and has no public switch. Repeats are counted where Node reports HTTP/2 streams.';
  readonly unlistable = new Set(['snapshot'] as const);
  private client: ModalClient | null = null;
  private app: Promise<App> | null = null;

  private get api(): ModalClient {
    this.client ??= new ModalClient({ tokenId: needEnv('MODAL_TOKEN_ID'), tokenSecret: needEnv('MODAL_TOKEN_SECRET') });
    return this.client;
  }
  private getApp(create: boolean): Promise<App> {
    if (!create) return this.api.apps.fromName(PROJECT);
    this.app ??= this.api.apps.fromName(PROJECT, { createIfMissing: true });
    return this.app;
  }
  async capabilities(): Promise<Capabilities> {
    // The SDK says pause "saves the Sandbox's state" without saying whether that includes memory.
    return { pause: 'yes', pausePreservesMemory: 'unknown', snapshot: 'yes', fork: 'unknown', exposePort: 'yes', customImage: 'yes', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    return { ...s, diskGiB: null };
  }
  async checkAuth(): Promise<void> {
    await providerCall('list sandboxes', async () => {
      for await (const _ of this.api.sandboxes.list({ tags: { project: PROJECT } })) break;
    });
  }
  private box(h: SandboxHandle): Sandbox {
    return h.raw as Sandbox;
  }
  private async start(spec: SandboxSpec, imageId?: string): Promise<SandboxHandle> {
    const b = await providerCall('create', async () => {
      const app = await this.getApp(true);
      const image = imageId ? await this.api.images.fromId(imageId) : this.api.images.fromRegistry(spec.image ?? STOCK_IMAGE);
      return this.api.sandboxes.create(app, image, {
        // Modal counts physical cores. We count two vCPUs per core.
        cpu: spec.size.vcpus / 2, memoryMiB: spec.size.memGiB * 1024, timeoutMs: spec.ttlSeconds * 1000,
        name: spec.name, tags: { project: PROJECT, run: spec.runId, name: spec.name }, experimentalPersistent: true,
      });
    });
    const h: SandboxHandle = { provider: this.id, id: b.sandboxId, name: spec.name, workdir: '/root', documentedSize: spec.size, raw: b };
    spec.onId?.(b.sandboxId);
    // create returns once the sandbox is accepted. Wait until it can run a command.
    await this.exec(h, { cmd: 'true', timeoutMs: 120_000 });
    return h;
  }
  create(spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    return providerCall('exec', async () => {
      const p = await this.box(h).exec(['sh', '-c', c.cmd], { workdir: c.cwd ?? h.workdir, timeoutMs: c.timeoutMs, stdout: 'pipe', stderr: 'pipe', ...(c.env ? { env: c.env } : {}) });
      const [stdout, stderr, exitCode] = await Promise.all([p.stdout.readText(), p.stderr.readText(), p.wait()]);
      if (exitCode === 124) throw new TimeoutError('command timed out');
      return { exitCode, stdout, stderr };
    });
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.box(h).filesystem.writeBytes(data, path));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', () => this.box(h).filesystem.readBytes(path));
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('pause', () => this.box(h).experimentalPause({ wait: true }));
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await providerCall('resume', () => this.box(ref.handle).experimentalResume());
    return ref.handle;
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    const i = await providerCall('snapshot', () => this.box(h).snapshotFilesystem());
    return { provider: this.id, id: i.imageId, name, runId: name.split('-')[1] ?? '' };
  }
  restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, ref.id);
  }
  async exposePort(): Promise<string> {
    throw new UnsupportedError('Modal needs ports declared at create time; the adapter does not do that yet');
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', async () => {
      const b = await this.api.sandboxes.fromId(ref.id);
      await b.terminate({ wait: true });
    });
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => this.api.images.delete(ref.id));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    return providerCall('list', async () => {
      const out: ResourceRef[] = [];
      try {
        const app = await this.getApp(false);
        // The tag filter does the selection. The name tag is then checked for each one.
        for await (const b of this.api.sandboxes.list({ appId: app.appId, tags: { run: runId } })) {
          out.push({ provider: this.id, kind: 'sandbox', id: b.sandboxId, name: (await b.getTags())['name'] ?? '', runId });
        }
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
      return out.filter((r) => ownedBy(runId, r.name));
    });
  }
  async close(): Promise<void> {
    this.client?.close();
    this.client = null;
    this.app = null;
  }
}
