import { BoatApi, Configuration, type CreateSandboxRequestTypeEnum } from '@boatdev/sdk';
import { ProviderError, providerCall, TimeoutError } from '../../core/errors.ts';
import { ownedBy, PROJECT, resourcePrefix } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { atLeast, gone, needEnv, pollUntil, seconds } from '../common.ts';

const SIZES = [
  { type: 'small', vcpus: 2, memGiB: 4, diskGiB: 51 }, { type: 'default', vcpus: 4, memGiB: 8, diskGiB: 51 },
  { type: 'large', vcpus: 8, memGiB: 16, diskGiB: 111 }, { type: 'xlarge', vcpus: 16, memGiB: 32, diskGiB: 251 },
] as const;
const READY = new Set(['ready', 'idle', 'running']);
const DEAD = new Set(['error', 'cancelled']);

/**
 * UNVERIFIED: written from the @boatdev/sdk 1.17.0 source. Never run live.
 *
 * Boat has no pause. `pause` here is its stop, which keeps the disk, so it is declared as not keeping memory.
 */
export class BoatProvider implements SandboxProvider {
  readonly id = 'boat';
  readonly sdkVersion = '@boatdev/sdk@1.17.0';
  readonly envVars = ['BOAT_API_KEY'] as const;
  readonly apiHost = 'boat.dev';
  readonly retryPolicy = 'The generated SDK client has no retries. Create sends an idempotency key.';
  private client: BoatApi | null = null;

  private get api(): BoatApi {
    this.client ??= new BoatApi(new Configuration({ basePath: process.env['BOAT_BASE_URL'] ?? 'https://boat.dev/api/v1', accessToken: needEnv('BOAT_API_KEY') }));
    return this.client;
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'no', snapshot: 'yes', fork: 'yes', exposePort: 'yes', customImage: 'no', labels: 'yes' };
  }
  resolveSize(s: Size): Size {
    const { vcpus, memGiB, diskGiB } = atLeast(SIZES, s);
    return { vcpus, memGiB, diskGiB };
  }
  private type(s: Size): CreateSandboxRequestTypeEnum {
    return SIZES.find((x) => x.vcpus === s.vcpus && x.memGiB === s.memGiB)?.type ?? 'default';
  }
  async checkAuth(): Promise<void> {
    await providerCall('limits', () => this.api.limits());
  }
  private async waitReady(id: string, timeoutMs = 300_000): Promise<void> {
    await pollUntil('ready', timeoutMs, async () => {
      const s = (await this.api.get({ sandboxId: id })).sandbox;
      if (DEAD.has(s.state)) throw new ProviderError(`sandbox entered state ${s.state}: ${s.error ?? ''}`);
      return READY.has(s.state) ? true : undefined;
    });
  }
  private async start(spec: SandboxSpec, from?: string): Promise<SandboxHandle> {
    return providerCall('create', async () => {
      const r = await this.api.create({
        idempotencyKey: spec.name,
        createSandboxRequest: {
          type: this.type(spec.size), ttlSeconds: spec.ttlSeconds, name: spec.name, labels: { project: PROJECT, run: spec.runId },
          // Keep the account's own secrets and logins out of the sandbox.
          noEnv: true, ...(from ? { from } : {}),
        },
      });
      spec.onId?.(r.sandbox.id);
      await this.waitReady(r.sandbox.id);
      return { provider: this.id, id: r.sandbox.id, name: spec.name, workdir: '/home/user', documentedSize: spec.size, raw: null };
    });
  }
  create(spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    const r = await providerCall('exec', () =>
      this.api.command({ sandboxId: h.id, commandRequest: { command: c.cmd, cwd: c.cwd ?? h.workdir, timeoutSeconds: Math.min(600, seconds(c.timeoutMs)), ...(c.env ? { env: c.env } : {}) } }),
    );
    if (!('stdout' in r)) throw new ProviderError('Boat returned a detached command');
    if (r.timedOut) throw new TimeoutError('command timed out');
    if (r.stdoutTruncated || r.stderrTruncated) throw new ProviderError('Boat truncated the command output');
    return { exitCode: r.exitCode ?? 137, stdout: r.stdout, stderr: r.stderr };
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.api.writeFile({ sandboxId: h.id, fileWriteRequest: { path, content: Buffer.from(data).toString('base64'), encoding: 'base64' } }));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    const r = await providerCall('download', () => this.api.readFile({ sandboxId: h.id, path, encoding: 'base64' }));
    return Buffer.from(r.content, r.encoding === 'base64' ? 'base64' : 'utf8');
  }
  async pause(h: SandboxHandle): Promise<PauseRef> {
    await providerCall('stop', async () => {
      await this.api.stop({ sandboxId: h.id, stopRequest: {} });
      await pollUntil('stop', 300_000, async () => ((await this.api.get({ sandboxId: h.id })).sandbox.state === 'archived' ? true : undefined));
    });
    return { provider: this.id, id: h.id, name: h.name, handle: h };
  }
  async resume(ref: PauseRef): Promise<SandboxHandle> {
    await providerCall('resume', async () => {
      await this.api.resume({ sandboxId: ref.id, resumeRequest: { ttlSeconds: 3600 } });
      await this.waitReady(ref.id);
    });
    return ref.handle;
  }
  async snapshot(h: SandboxHandle, name: string): Promise<SnapshotRef> {
    await providerCall('snapshot', async () => {
      await this.api.saveSavedSnapshot({ savedSnapshotSaveRequest: { sandboxId: h.id, name } });
      await pollUntil('snapshot', 600_000, async () => {
        const s = (await this.api.getSavedSnapshot({ name })).snapshot;
        if (s.error) throw new ProviderError(`snapshot failed: ${s.error}`);
        return s.status === 'ready' ? true : undefined;
      });
    });
    return { provider: this.id, id: name, name, runId: name.split('-')[1] ?? '' };
  }
  restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, ref.id);
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', () => this.api.deleteSandbox({ sandboxId: ref.id, xAsciiConfirmDelete: ref.id }));
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => this.api.deleteSavedSnapshot({ name: ref.id }));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    return providerCall('list', async () => {
      const out: ResourceRef[] = [];
      let cursor: string | null | undefined;
      do {
        const p = await this.api.sandboxes({ namePrefix: resourcePrefix(runId), limit: 100, ...(cursor ? { cursor } : {}) });
        for (const s of p.sandboxes) out.push({ provider: this.id, kind: 'sandbox', id: s.id, name: s.name, runId });
        cursor = p.pageInfo?.nextCursor;
      } while (cursor);
      for (const s of (await this.api.listSavedSnapshots()).snapshots) out.push({ provider: this.id, kind: 'snapshot', id: s.name, name: s.name, runId });
      return out.filter((r) => ownedBy(runId, r.name));
    });
  }
}
