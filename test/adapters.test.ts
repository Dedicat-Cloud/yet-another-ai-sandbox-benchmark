import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../core/budget.ts';
import { loadProviderList } from '../core/config.ts';
import { conform } from '../core/conform.ts';
import { worstCase } from '../core/cost.ts';
import { fromProvider } from '../core/errors.ts';
import { Ledger } from '../core/ledger.ts';
import type { SandboxHandle } from '../core/types.ts';
import { CloudflareProvider, parseExecStream } from '../providers/cloudflare/index.ts';
import { ComputeSDKProvider, UPSTREAMS } from '../providers/computesdk/index.ts';
import { isNotFound } from '../providers/common.ts';
import { FakeProvider, type FakeOptions } from '../providers/fake/index.ts';
import { ADAPTER_IDS, loadProvider } from '../providers/registry.ts';
import { prices, ROOT, RUN, tmp } from './helpers.ts';

afterEach(() => vi.unstubAllEnvs());
const want = { vcpus: 2, memGiB: 4, diskGiB: 10 };

/** None of this proves an adapter works. Only a live conformance run can. */
describe.each(ADAPTER_IDS)('%s adapter (offline checks only)', (id) => {
  it('declares itself consistently', async () => {
    const p = await loadProvider(id, tmp());
    const c = await p.capabilities();
    expect(p.id).toBe(id);
    expect(p.envVars.length).toBeGreaterThan(0);
    if (c.pause === 'yes') expect(!!p.pause && !!p.resume).toBe(true);
    if (c.snapshot === 'yes') expect(!!p.snapshot && !!p.restore && !!p.deleteSnapshot).toBe(true);
    if (c.labels === 'no') expect(p.unlistable?.has('sandbox')).toBe(true);
    const s = p.resolveSize(want);
    expect(s.vcpus).toBeGreaterThanOrEqual(2);
    expect(s.memGiB).toBeGreaterThanOrEqual(4);
    const price = prices.providers[id];
    expect(price && worstCase(price, s, 600)).toBeGreaterThan(0);
    const info = loadProviderList(join(ROOT, 'providers.yaml')).find((x) => x.id === id);
    expect(info?.adapter).toBe(id);
    expect(info?.adapter_status).toMatch(/^(UNVERIFIED|VERIFIED \d{4}-\d\d-\d\d)$/);
    expect([...(info?.env_vars ?? [])].sort()).toEqual([...p.envVars].sort());
    expect(readFileSync(join(ROOT, 'providers', id.replace(/^computesdk-.*/, 'computesdk'), 'PROVIDER.md'), 'utf8')).toContain('UNVERIFIED');
  });
  it('stops at a missing key, before any request, and names the variable', async () => {
    const p = await loadProvider(id, tmp());
    for (const v of p.envVars) vi.stubEnv(v, '');
    const net = vi.spyOn(globalThis, 'fetch');
    await expect(p.create({ runId: RUN, name: `yaasb-${RUN}-x`, size: p.resolveSize(want), image: null, ttlSeconds: 60 })).rejects.toThrow(new RegExp(p.envVars.join('|')));
    expect(net).not.toHaveBeenCalled();
    net.mockRestore();
  });
});

const deps = (dir: string) => ({ runId: RUN, ledger: new Ledger(join(dir, 'l.jsonl')), budget: new Budget(join(dir, 's.jsonl'), { runUsd: 9, providerUsd: 9, dayUsd: 9 }, RUN, true), prices, log: () => undefined });
const opts = { size: want, image: null, ttlSeconds: 300, createTimeoutMs: 5000 };

describe('conformance test', () => {
  const go = async (o: Omit<FakeOptions, 'stateDir'> = {}) => {
    const dir = tmp();
    return conform(new FakeProvider({ stateDir: join(dir, 'fake'), ...o }), deps(dir), opts, true);
  };
  it('passes the simulator', async () => {
    const r = await go();
    expect(r.filter((x) => x.result !== 'pass')).toEqual([]);
    expect(r.length).toBeGreaterThan(11);
  });
  it('fails an adapter whose destroy does nothing', async () => {
    const r = await go({ faults: { destroyLies: 9 } });
    expect(r.at(-1)?.result).toBe('fail');
  });
  it('marks a missing feature unsupported', async () => {
    const r = await go({ capabilities: { pause: 'no' } });
    expect(r.find((x) => x.check.startsWith('pause'))?.result).toBe('unsupported');
  });
});

describe('cloudflare bridge', () => {
  it('parses the exec stream', () => {
    const b = (s: string): string => Buffer.from(s).toString('base64');
    expect(parseExecStream(`event: stdout\ndata: ${b('hé')}\n\nevent: stderr\ndata: ${b('e')}\n\nevent: stdout\ndata: ${b('llo')}\n\nevent: exit\ndata: {"exit_code": 3}\n\n`)).toEqual({ exitCode: 3, stdout: 'héllo', stderr: 'e' });
    expect(() => parseExecStream('event: error\ndata: {"error":"exec timeout","code":"x"}\n\n')).toThrow(/timeout/);
    expect(() => parseExecStream(`event: stdout\ndata: ${b('x')}\n\n`)).toThrow(/without an exit/);
  });
  it('sends the documented requests', async () => {
    const seen: string[] = [];
    const body = async (q: IncomingMessage): Promise<string> => {
      let s = '';
      for await (const c of q) s += String(c);
      return s;
    };
    const srv = createServer((q, a) => {
      void body(q).then((b) => {
        seen.push(`${q.method} ${q.url} ${q.headers.authorization} ${b}`);
        if (q.method === 'POST' && q.url === '/v1/sandbox') return a.end('{"id":"cf1"}');
        if (q.url?.endsWith('/exec')) return a.end('event: exit\ndata: {"exit_code":0}\n\n');
        a.writeHead(q.method === 'DELETE' ? 404 : 200).end('{"ok":true}');
      });
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    vi.stubEnv('CLOUDFLARE_SANDBOX_URL', `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`);
    vi.stubEnv('CLOUDFLARE_SANDBOX_API_KEY', 'k');
    const p = new CloudflareProvider();
    const ids: string[] = [];
    const h = await p.create({ runId: RUN, name: `yaasb-${RUN}-x`, size: p.resolveSize(), image: null, ttlSeconds: 60, onId: (i) => ids.push(i) });
    await p.upload(h, Buffer.from('hi'), '/workspace/a b.txt');
    await p.destroy(h);
    srv.close();
    expect(ids).toEqual(['cf1']);
    expect(seen).toEqual([
      'POST /v1/sandbox Bearer k ', 'POST /v1/sandbox/cf1/exec Bearer k {"argv":["sh","-c","true"],"timeout_ms":120000,"cwd":"/workspace"}',
      'PUT /v1/sandbox/cf1/file/workspace/a%20b.txt Bearer k hi', 'DELETE /v1/sandbox/cf1 Bearer k ',
    ]);
  });
});

describe('computesdk gateway', () => {
  const H = { provider: 'computesdk-e2b', id: 's1', name: 'n', workdir: '/tmp', documentedSize: want };
  const p = new ComputeSDKProvider('e2b');
  const box = (r: object): SandboxHandle => ({ ...H, raw: { runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0, ...r }) } });

  it('offers every provider the adapter knows', () => {
    expect(ADAPTER_IDS.filter((i) => i.startsWith('computesdk-'))).toEqual(Object.keys(UPSTREAMS).map((u) => `computesdk-${u}`));
  });
  it('turns a silent time limit and silent truncation into errors', async () => {
    await expect(p.exec(box({ exitCode: 124 }), { cmd: 'x', timeoutMs: 0 })).rejects.toThrow(/no exit within/);
    expect((await p.exec(box({ exitCode: 124 }), { cmd: 'x', timeoutMs: 60_000 })).exitCode).toBe(124);
    await expect(p.exec(box({ stdout: 'x'.repeat(2 ** 20) }), { cmd: 'x', timeoutMs: 60_000 })).rejects.toThrow(/truncated/);
  });
  it('moves binary files of any size through a text-only API', async () => {
    const dir = tmp();
    const local: SandboxHandle = { ...H, raw: {
      runCommand: async (cmd: string) => ({ exitCode: 0, stderr: '', stdout: execFileSync('sh', ['-c', cmd], { encoding: 'utf8', maxBuffer: 2 ** 24 }) }),
      // Refuses to replace a file, as the gateway does when it changes user after a resume.
      filesystem: { writeFile: async (f: string, s: string) => writeFileSync(f, s, { flag: 'wx' }) },
    } };
    for (const n of [0, 5, 750_000, 3_000_001]) {
      const data = randomBytes(n);
      await p.upload(local, data, join(dir, "a b'c"));
      expect(Buffer.from(await p.download(local, join(dir, "a b'c"))).equals(data)).toBe(true);
    }
    expect(readdirSync(dir)).toEqual(["a b'c"]);
  });
  it('repeats a file write once after a server error, and no more', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const names: string[] = [];
    const flaky = (fails: number, status: number): SandboxHandle => ({ ...box({}), raw: { ...(box({}).raw as object), filesystem: { writeFile: async (f: string) => {
      names.push(f);
      if (names.length <= fails) throw Object.assign(new Error('x'), { status });
    } } } });
    await p.upload(flaky(1, 500), Buffer.from('a'), '/tmp/f');
    expect(new Set(names).size).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    names.length = 0;
    await expect(p.upload(flaky(2, 500), Buffer.from('a'), '/tmp/f')).rejects.toThrow('x');
    names.length = 0;
    await expect(p.upload(flaky(1, 403), Buffer.from('a'), '/tmp/f')).rejects.toThrow('x');
    expect(names).toHaveLength(1);
    warn.mockRestore();
  });
  it('finds paused and half-made sandboxes on every page, and only our own', async () => {
    vi.stubEnv('COMPUTE_API_KEY', 'k');
    const s = (id: string, provider: string | null, label: string | null) => ({ id, provider, label });
    const pages: Record<string, unknown> = {
      'creating': { sandboxes: [s('a', null, `yaasb-${RUN}-1`)], nextCursor: null },
      'running': { sandboxes: [s('b', 'modal', `yaasb-${RUN}-2`), s('c', 'e2b', 'someone-else'), s('d', 'e2b', null)], nextCursor: 'n' },
      'running n': { sandboxes: [s('e', 'e2b', `yaasb-${RUN}-3`)], nextCursor: null },
      'paused': { sandboxes: [s('f', 'e2b', `yaasb-${RUN}-4`)], nextCursor: null },
    };
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) => {
      const q = new URL(u instanceof Request ? u.url : u).searchParams;
      return Response.json(pages[[q.get('status'), q.get('cursor')].filter(Boolean).join(' ')]);
    });
    expect((await p.listOwned(RUN)).map((r) => r.id).sort()).toEqual(['a', 'e', 'f']);
    net.mockRestore();
  });
});

it('sorts SDK errors into quota, timeout and failure', () => {
  const err = (o: object): Error => Object.assign(new Error('x'), o);
  expect(fromProvider('c', err({ status: 429 })).status).toBe('quota');
  expect(fromProvider('c', err({ statusCode: 402 })).status).toBe('quota');
  expect(fromProvider('c', err({ status: 503, code: 'capacity_limit' })).status).toBe('failed');
  expect(fromProvider('c', err({ name: 'TimeoutError' })).status).toBe('timeout');
  expect(fromProvider('c', err({ status: 500 })).status).toBe('failed');
  // A 404 must still read as "already gone" after it has been wrapped.
  expect(isNotFound(fromProvider('c', err({ status: 404 })))).toBe(true);
});
