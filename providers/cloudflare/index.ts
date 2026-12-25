import { ProviderError, providerCall, TimeoutError } from '../../core/errors.ts';
import type { Capabilities, Command, ExecResult, ResourceRef, SandboxHandle, SandboxProvider, SandboxSpec, Size } from '../../core/types.ts';
import { gone, needEnv } from '../common.ts';

class HttpError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    let code: string | null = null;
    try {
      const j = JSON.parse(body) as { code?: string };
      code = j.code ?? null;
    } catch {
      // Not JSON.
    }
    this.code = code;
  }
}

/** Parses the bridge's exec stream: base64 `stdout` and `stderr` chunks, then `exit` or `error`. */
export function parseExecStream(text: string): ExecResult {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let exitCode: number | null = null;
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event = 'message';
    const data: string[] = [];
    for (const l of block.split(/\r?\n/)) {
      if (l.startsWith('event:')) event = l.slice(6).trim();
      else if (l.startsWith('data:')) data.push(l.slice(5).trim());
    }
    const d = data.join('\n');
    if (event === 'stdout') out.push(Buffer.from(d, 'base64'));
    else if (event === 'stderr') err.push(Buffer.from(d, 'base64'));
    else if (event === 'exit') exitCode = (JSON.parse(d) as { exit_code: number }).exit_code;
    else if (event === 'error') {
      const e = JSON.parse(d) as { error: string; code?: string };
      if (/timeout/i.test(`${e.code ?? ''} ${e.error}`)) throw new TimeoutError(e.error);
      throw new ProviderError(e.error, { code: e.code ?? null });
    }
  }
  if (exitCode === null) throw new ProviderError('The command stream ended without an exit event');
  return { exitCode, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
}

/**
 * UNVERIFIED: written from Cloudflare's bridge HTTP reference. Never run live.
 *
 * Cloudflare sandboxes are driven from a Worker, so the owner deploys Cloudflare's own bridge Worker first.
 * Its instance type fixes the size. The bridge has no list, name or label, so cleanup uses our ledger.
 */
export class CloudflareProvider implements SandboxProvider {
  readonly id = 'cloudflare';
  readonly sdkVersion = 'sandbox-bridge v0 (HTTP)';
  readonly envVars = ['CLOUDFLARE_SANDBOX_API_KEY', 'CLOUDFLARE_SANDBOX_URL'] as const;
  readonly retryPolicy = 'None. We call the bridge with plain fetch.';
  readonly unlistable = new Set(['sandbox'] as const);

  private async req(method: string, path: string, o: { json?: unknown; bytes?: Uint8Array; timeoutMs?: number } = {}): Promise<Response> {
    const base = needEnv('CLOUDFLARE_SANDBOX_URL').replace(/\/+$/, '');
    const r = await fetch(base + path, {
      method, signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
      headers: { Authorization: `Bearer ${needEnv('CLOUDFLARE_SANDBOX_API_KEY')}`, ...(o.json ? { 'Content-Type': 'application/json' } : o.bytes ? { 'Content-Type': 'application/octet-stream' } : {}) },
      ...(o.json ? { body: JSON.stringify(o.json) } : o.bytes ? { body: new Uint8Array(o.bytes) } : {}),
    });
    if (!r.ok) throw new HttpError(r.status, await r.text());
    return r;
  }
  private file(h: SandboxHandle, path: string): string {
    return `/v1/sandbox/${encodeURIComponent(h.id)}/file/${path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`;
  }
  async capabilities(): Promise<Capabilities> {
    return { pause: 'no', pausePreservesMemory: 'no', snapshot: 'no', fork: 'no', exposePort: 'unknown', customImage: 'unknown', labels: 'no' };
  }
  resolveSize(): Size {
    // standard-3, the smallest preset with 2 vCPU. The deployed Worker must use it.
    return { vcpus: 2, memGiB: 8, diskGiB: 16 };
  }
  async checkAuth(): Promise<void> {
    await providerCall('openapi', async () => void (await (await this.req('GET', '/v1/openapi.json')).text()));
  }
  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const { id } = await providerCall('create', async () => (await (await this.req('POST', '/v1/sandbox')).json()) as { id: string });
    const h: SandboxHandle = { provider: this.id, id, name: spec.name, workdir: '/workspace', documentedSize: spec.size, raw: null };
    spec.onId?.(id);
    // The ID comes back before a container exists. The first command starts it.
    await this.exec(h, { cmd: 'true', timeoutMs: 120_000 });
    return h;
  }
  async exec(h: SandboxHandle, c: Command): Promise<ExecResult> {
    return providerCall('exec', async () => {
      const env = Object.entries(c.env ?? {}).map(([k, v]) => `${k}=${v}`);
      const argv = [...(env.length ? ['env', ...env] : []), 'sh', '-c', c.cmd];
      const r = await this.req('POST', `/v1/sandbox/${encodeURIComponent(h.id)}/exec`, { json: { argv, timeout_ms: c.timeoutMs, cwd: c.cwd ?? h.workdir }, timeoutMs: c.timeoutMs + 10_000 });
      return parseExecStream(await r.text());
    });
  }
  async upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void> {
    await providerCall('upload', async () => void (await (await this.req('PUT', this.file(h, path), { bytes: data })).text()));
  }
  async download(h: SandboxHandle, path: string): Promise<Uint8Array> {
    return providerCall('download', async () => new Uint8Array(await (await this.req('GET', this.file(h, path))).arrayBuffer()));
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('destroy', () => this.req('DELETE', `/v1/sandbox/${encodeURIComponent(ref.id)}`));
  }
  async listOwned(): Promise<ResourceRef[]> {
    return [];
  }
}
