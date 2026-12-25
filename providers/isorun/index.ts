import { Isorun, type Sandbox } from 'isorun';
import { ProviderError, providerCall } from '../../core/errors.ts';
import { shq } from '../../core/session.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { atLeast, gone, needEnv, seconds } from '../common.ts';

/** RAM pairs listed in the docs. The default is 1 vCPU / 1 GiB. */
const SIZES: Size[] = [{ vcpus: 1, memGiB: 1, diskGiB: null }, { vcpus: 2, memGiB: 4, diskGiB: null }, { vcpus: 4, memGiB: 8, diskGiB: null }, { vcpus: 8, memGiB: 16, diskGiB: null }];

/**
 * UNVERIFIED: written from the isorun 1.0.3 SDK source. Never run live.
 *
 * Sandboxes have no name or label, so nothing in the account can be recognized as ours except by ID.
 * Cleanup uses our ledger, and the auto-destroy timer covers creates that never answered.
 */
export class IsorunProvider implements SandboxProvider {
  readonly id = 'isorun';
  readonly sdkVersion = 'isorun@1.0.3';
  readonly envVars = ['ISORUN_API_KEY'] as const;
  readonly retryPolicy = 'The SDK may send a request again over HTTP/2 when its HTTP/3 connection fails. HTTP/3 requests are invisible to our counter.';
  readonly unlistable = new Set(['sandbox', 'snapshot'] as const);
  private client: Isorun | null = null;

  private get api(): Isorun {
    this.client ??= new Isorun({ apiKey: needEnv('ISORUN_API_KEY') });
    return this.client;
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'yes', exposePort: 'yes', customImage: 'yes', labels: 'no' };
  }
  resolveSize(s: Size): Size {
    return { ...atLeast(SIZES, s), diskGiB: s.diskGiB ?? 10 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('usage', () => this.api.usage());
  }
  private box(h: SandboxHandle): Sandbox {
    return h.raw as Sandbox;
  }
  private wrap(b: Sandbox, name: string): SandboxHandle {
    return { provider: this.id, id: b.id, name, workdir: '/tmp', documentedSize: { vcpus: b.vcpus, memGiB: b.memMiB / 1024, diskGiB: b.diskMiB / 1024 }, raw: b };
  }
  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const b = await providerCall('create', () =>
      this.api.create({ vcpus: spec.size.vcpus, memMiB: spec.size.memGiB * 1024, diskMiB: (spec.size.diskGiB ?? 10) * 1024, timeoutSec: spec.ttlSeconds, ...(spec.image ? { image: spec.image } : {}) }),
    );
    return this.wrap(b, spec.name);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    const env = Object.entries(c.env ?? {}).map(([k, v]) => `export ${k}=${shq(v)}; `).join('');
    return providerCall('exec', () => this.box(h).exec(`cd ${shq(c.cwd ?? h.workdir)} && { ${env}${c.cmd}\n}`, seconds(c.timeoutMs), { timeoutMs: c.timeoutMs + 10_000 }));
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.box(h).writeFile(path, data));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    // The SDK reads files as text, which would damage binary data.
    const r = await this.exec(h, { cmd: `base64 ${shq(path)}`, timeoutMs: 120_000 });
    if (r.exitCode !== 0) throw new ProviderError(`download failed: ${r.stderr.slice(0, 200)}`);
    return Buffer.from(r.stdout, 'base64');
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('hibernate', () => this.box(h).hibernate());
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await providerCall('resume', () => this.box(ref.handle).resume());
    return ref.handle;
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    const s = await providerCall('snapshot', () => this.box(h).snapshot());
    return { provider: this.id, id: s.id, name, runId: name.split('-')[1] ?? '' };
  }
  async restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    const b = await providerCall('restore', () => this.api.restore(ref.id));
    spec.onId?.(b.id);
    // restore takes no options, so the timer has to be set afterwards.
    await providerCall('set timeout', () => b.setTimeout(spec.ttlSeconds));
    return this.wrap(b, spec.name);
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', async () => {
      const b = await this.api.get(ref.id);
      if (b) await b.destroy();
    });
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => this.api.deleteSnapshot(ref.id));
  }
  async listOwned(): Promise<ResourceRef[]> {
    return [];
  }
  async close(): Promise<void> {
    this.client?.close();
    this.client = null;
  }
}
