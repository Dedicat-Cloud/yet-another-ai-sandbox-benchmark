import { readFileSync } from 'node:fs';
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
import { CloudflareProvider, parseExecStream } from '../providers/cloudflare/index.ts';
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
    expect(info?.adapter_status).toBe('UNVERIFIED');
    expect([...(info?.env_vars ?? [])].sort()).toEqual([...p.envVars].sort());
    expect(readFileSync(join(ROOT, 'providers', id, 'PROVIDER.md'), 'utf8')).toContain('UNVERIFIED');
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
