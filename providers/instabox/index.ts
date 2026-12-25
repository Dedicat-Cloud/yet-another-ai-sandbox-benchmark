import { CommandExitError, Sandbox } from '@insforge/instabox-sdk';
import { ProviderError, providerCall, TimeoutError } from '../../core/errors.ts';
import { ownedBy, PROJECT } from '../../core/types.ts';
import type { Capabilities, Command, ExecResult, PauseRef, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size, SnapshotRef } from '../../core/types.ts';
import { gone, needEnv, pollUntil } from '../common.ts';

/** UNVERIFIED: written from the @insforge/instabox-sdk 0.11.0 source and README. Never run live. */
export class InstaBoxProvider implements SandboxProvider {
  readonly id = 'instabox';
  readonly sdkVersion = '@insforge/instabox-sdk@0.11.0';
  readonly envVars = ['INSTABOX_API_KEY'] as const;
  readonly apiHost = 'api.instabox.sh';
  readonly retryPolicy = 'The SDK retries API calls with an idempotency key and has no switch for it. Commands are not retried. Suspected repeats are counted per attempt.';

  private conn() {
    return { apiKey: needEnv('INSTABOX_API_KEY') };
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'no', exposePort: 'yes', customImage: 'yes', labels: 'yes' };
  }
  resolveSize(): Size {
    // The SDK README says the hosted API refuses size options and always gives this one: 16 GiB root + 20 GiB data.
    // The pricing page lists 2 vCPU / 4 GiB on paid plans. Check this in the first smoke run.
    return { vcpus: 4, memGiB: 8, diskGiB: 36 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('usage', () => Sandbox.usage(this.conn()));
  }
  private box(h: SandboxHandle): Sandbox {
    return h.raw as Sandbox;
  }
  private async start(spec: SandboxSpec, source?: string): Promise<SandboxHandle> {
    const o = {
      ...this.conn(), name: spec.name, metadata: { project: PROJECT, run: spec.runId },
      // The deadline stops the machine but does not delete it. The reaper does that. Allowed: 60 s to 24 h.
      archiveMs: Math.min(86_400, Math.max(60, spec.ttlSeconds)) * 1000,
      // Keep the account's stored secrets out.
      vault: false,
    };
    const b = await providerCall('create', () => (source ? Sandbox.create(source, o) : Sandbox.create(o)));
    return { provider: this.id, id: b.sandboxId, name: spec.name, workdir: '/data/home', documentedSize: spec.size, raw: b };
  }
  create(spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, spec.image ?? undefined);
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    return providerCall('exec', async () => {
      try {
        const r = await this.box(h).commands.run(c.cmd, { cwd: c.cwd ?? h.workdir, timeoutMs: Math.min(600_000, c.timeoutMs), ...(c.env ? { envs: c.env } : {}) });
        if (r.truncated) throw new ProviderError('InstaBox truncated the command output');
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      } catch (e) {
        if (!(e instanceof CommandExitError)) throw e;
        if (e.timedOut) throw new TimeoutError('command timed out');
        return { exitCode: e.exitCode, stdout: e.stdout, stderr: e.stderr };
      }
    });
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', () => this.box(h).files.write(path, data));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', () => this.box(h).files.read(path, { format: 'bytes' }));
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
    const id = await providerCall('snapshot', async () => {
      const s = await this.box(h).createSnapshot({ name });
      await pollUntil('snapshot', 600_000, async () => ((await Sandbox.getSnapshot(s.id, this.conn())).status === 'pending' ? undefined : true));
      return s.id;
    });
    return { provider: this.id, id, name, runId: name.split('-')[1] ?? '' };
  }
  restore(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle> {
    return this.start(spec, ref.id);
  }
  async exposePort(h: SandboxHandle, port: number): Promise<string> {
    return (await providerCall('publish port', () => this.box(h).ports.publish(port))).url;
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', () => Sandbox.kill(ref.id, this.conn()));
  }
  async deleteSnapshot(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete snapshot', () => Sandbox.deleteSnapshot(ref.id, this.conn()));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    return providerCall('list', async () => {
      const boxes = await Sandbox.list({ ...this.conn(), metadata: { run: runId } });
      const snaps = await Sandbox.listSnapshots(this.conn());
      return [
        ...boxes.map((s): ResourceRef => ({ provider: this.id, kind: 'sandbox', id: s.sandboxId, name: s.name, runId })),
        ...snaps.map((s): ResourceRef => ({ provider: this.id, kind: 'snapshot', id: s.id, name: s.name, runId })),
      ].filter((r) => ownedBy(runId, r.name));
    });
  }
}
