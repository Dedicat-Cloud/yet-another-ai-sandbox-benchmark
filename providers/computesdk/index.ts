import { randomBytes } from 'node:crypto';
import { platform, PlatformClient, type SandboxSummary } from 'computesdk';
import { now } from '../../core/clock.ts';
import { errorFacts, ProviderError, providerCall, TimeoutError } from '../../core/errors.ts';
import { shq } from '../../core/session.ts';
import { ownedBy } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size } from '../../core/types.ts';
import { atLeast, needEnv, pollUntil } from '../common.ts';

/** What a pause keeps at each provider ComputeSDK can place on, from its free dry run. null = it cannot pause there. */
export const UPSTREAMS = {
  archil: 'memory', beam: null, boat: 'files', daytona: 'memory', e2b: 'memory', freestyle: 'memory',
  groundbox: 'memory', microsandbox: null, modal: null, superserve: 'memory', vercel: 'files',
} as const satisfies Record<string, 'files' | 'memory' | null>;
export type Upstream = keyof typeof UPSTREAMS;

const SIZES = { medium: { vcpus: 2, memGiB: 4, diskGiB: null }, large: { vcpus: 4, memGiB: 8, diskGiB: null }, xlarge: { vcpus: 8, memGiB: 16, diskGiB: null } } satisfies Record<string, Size>;
/** Disk in ComputeSDK's price list, by vCPUs. It lists none for the others; Microsandbox's 4 is what we saw. */
const DISK_GIB: Partial<Record<Upstream, (vcpus: number) => number | null>> = {
  boat: (v) => (v < 8 ? 47 : 103), daytona: (v) => 10 * v, e2b: () => 20, freestyle: () => 31, microsandbox: () => 4, modal: () => 512, superserve: (v) => (v === 2 ? 8 : null), vercel: () => 64,
};
const API = 'https://platform.computesdk.com';
/** The gateway cuts each output stream here and does not say so. */
const MAX_OUTPUT = 1 << 20;
/** A file write carries 4 MiB of JSON text, so this much binary fits once it is base64. */
const UPLOAD_CHUNK = 3_000_000;
const DOWNLOAD_CHUNK = 750_000;

type Box = Awaited<ReturnType<ReturnType<typeof platform>['instances']['create']>>;

/** One provider, reached through ComputeSDK's hosted gateway and paid from its credit. Never mix these numbers with direct ones. */
export class ComputeSDKProvider implements SandboxProvider {
  readonly id: string;
  readonly sdkVersion = 'computesdk@4.2.1';
  readonly envVars = ['COMPUTE_API_KEY'] as const;
  readonly apiHost = 'platform.computesdk.com';
  readonly retryPolicy = 'The SDK repeats a create under one idempotency key, repeats reads and deletes after network errors, and waits out rate limits and "sandbox is booting". We repeat a file write once after a server error, and log it. Requests also pass through ComputeSDK\'s gateway.';
  private readonly upstream: Upstream;

  constructor(upstream: Upstream) {
    this.upstream = upstream;
    this.id = `computesdk-${upstream}`;
  }
  private sdk() {
    return platform({ apiKey: needEnv('COMPUTE_API_KEY'), baseUrl: API });
  }
  private client(): PlatformClient {
    return new PlatformClient({ baseUrl: API, apiKey: needEnv('COMPUTE_API_KEY') });
  }
  private box(h: SandboxHandle): Box {
    return h.raw as Box;
  }
  async capabilities(): Promise<Capabilities> {
    const keeps = UPSTREAMS[this.upstream];
    return { pause: keeps ? 'yes' : 'no', pausePreservesMemory: keeps === 'memory' ? 'yes' : 'no', snapshot: 'unknown', fork: 'unknown', exposePort: 'yes', customImage: 'unknown', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    // Freestyle is not sold below large here.
    const size = atLeast(Object.values(SIZES).slice(this.upstream === 'freestyle' ? 1 : 0), s);
    return { ...size, diskGiB: DISK_GIB[this.upstream]?.(size.vcpus) ?? null };
  }
  async checkAuth(): Promise<void> {
    await providerCall('list', () => this.list('running'));
  }
  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const size = (Object.keys(SIZES) as (keyof typeof SIZES)[]).find((k) => SIZES[k].vcpus === spec.size.vcpus);
    const keeps = UPSTREAMS[this.upstream];
    const b = await providerCall('create', () =>
      this.sdk().instances.create({
        size, only: [this.upstream], byok: 'off', label: spec.name, timeout: spec.ttlSeconds * 1000,
        ...(keeps ? { requirePause: keeps } : {}), ...(spec.image ? { image: spec.image } : {}),
      }),
    );
    const detail = b.getInstance().detail;
    return { provider: this.id, id: b.sandboxId, name: spec.name, workdir: '/tmp', documentedSize: spec.size, image: detail?.image ?? null, region: detail?.attach?.region ?? null, raw: b };
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    const t0 = now();
    const r = await providerCall('exec', () => this.box(h).runCommand(c.cmd, { cwd: c.cwd ?? h.workdir, timeout: c.timeoutMs, ...(c.env ? { env: c.env } : {}) }));
    // A command that hits the limit comes back as an ordinary exit 124.
    if (r.exitCode === 124 && now() - t0 >= c.timeoutMs) throw new TimeoutError(`exec: no exit within ${c.timeoutMs} ms`);
    if (Math.max(Buffer.byteLength(r.stdout), Buffer.byteLength(r.stderr)) >= MAX_OUTPUT) throw new ProviderError('ComputeSDK truncated the command output at 1 MiB');
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }
  private async sh(h: SandboxHandle, cmd: string): Promise<string> {
    const r = await this.exec(h, { cmd, timeoutMs: 60_000 });
    if (r.exitCode !== 0) throw new ProviderError(`exit ${r.exitCode}: ${r.stderr.slice(0, 200)}`);
    return r.stdout;
  }
  /**
   * The files API carries text only, so binary goes as base64 pieces. Each piece gets a new name: after a
   * resume the gateway may write as another user, who can neither replace our files nor let us delete theirs.
   */
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    const buf = Buffer.from(data);
    for (let i = 0; i === 0 || i < buf.length; i += UPLOAD_CHUNK) {
      const part = await this.writePart(h, path, buf.subarray(i, i + UPLOAD_CHUNK).toString('base64'));
      await this.sh(h, `base64 -d ${shq(part)} ${i === 0 ? '>' : '>>'} ${shq(path)} && { rm -f ${shq(part)} 2>/dev/null || true; }`);
    }
  }
  /** Repeats one failed write, and says so: we cannot tell the gateway's errors from the provider's. A new name makes that safe. */
  private async writePart(h: SandboxHandle, path: string, text: string, again = true): Promise<string> {
    const part = `${path}.${randomBytes(4).toString('hex')}.b64`;
    try {
      await providerCall('upload', () => this.box(h).filesystem.writeFile(part, text));
      return part;
    } catch (e) {
      if (!again || (errorFacts(e).httpStatus ?? 0) < 500) throw e;
      console.warn(`${this.id}: a file write failed and was repeated: ${(e as Error).message}`);
      return this.writePart(h, path, text, false);
    }
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    const parts: Buffer[] = [];
    for (let i = 0; ; i += DOWNLOAD_CHUNK) {
      const b = Buffer.from(await this.sh(h, `test -r ${shq(path)} && tail -c +${i + 1} ${shq(path)} | head -c ${DOWNLOAD_CHUNK} | base64`), 'base64');
      parts.push(b);
      if (b.length < DOWNLOAD_CHUNK) return Buffer.concat(parts);
    }
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('pause', async () => this.box(h).pause?.());
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await providerCall('resume', async () => this.box(ref.handle).resume?.());
    // The call returns before commands work: E2B then answered 502 for a moment.
    await pollUntil('resume', 60_000, () => this.box(ref.handle).runCommand('true', { timeout: 10_000 }).then((r) => (r.exitCode === 0 ? true : undefined), () => undefined));
    return ref.handle;
  }
  async exposePort(h: SandboxHandle, port: number): Promise<string> {
    return providerCall('publish port', () => this.box(h).getUrl({ port }));
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    // The SDK treats an unknown ID as already gone.
    await providerCall('destroy', () => this.sdk().instances.destroy(ref.id));
  }
  private async list(status: string): Promise<SandboxSummary[]> {
    const out: SandboxSummary[] = [];
    let cursor: string | null = null;
    do {
      const r: { sandboxes: SandboxSummary[]; nextCursor: string | null } = await this.client().get('/api/v1/sandboxes', { status, limit: '100', ...(cursor ? { cursor } : {}) });
      out.push(...r.sandboxes);
      cursor = r.nextCursor;
    } while (cursor);
    return out;
  }
  /** The SDK's own list leaves out paused sandboxes and ones still being created, and both can cost money. */
  async listOwned(runId: string): Promise<ResourceRef[]> {
    const all = await providerCall('list', () => Promise.all(['creating', 'running', 'paused'].map((s) => this.list(s))));
    const mine = new Map(all.flat().filter((s) => s.provider === null || s.provider === this.upstream).map((s) => [s.id, s]));
    return [...mine.values()].map((s): ResourceRef => ({ provider: this.id, kind: 'sandbox', id: s.id, name: s.label ?? '', runId })).filter((r) => ownedBy(runId, r.name));
  }
}
