import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../core/budget.ts';
import { ProviderError } from '../core/errors.ts';
import { Ledger } from '../core/ledger.ts';
import { reap } from '../core/reaper.ts';
import type { ResourceRef } from '../core/types.ts';
import { checkHost, choose, type CheckDeps, type Want } from '../metal/hosts/check.ts';
import { Dedicat } from '../metal/hosts/dedicat.ts';
import { Hetzner } from '../metal/hosts/hetzner.ts';
import { HOSTS } from '../metal/hosts/index.ts';
import { Latitude } from '../metal/hosts/latitude.ts';
import { Ovh } from '../metal/hosts/ovh.ts';
import { PhoenixNap } from '../metal/hosts/phoenixnap.ts';
import type { Remote } from '../metal/hosts/remote.ts';
import type { HostProvider, HostState, Offer, OrderSpec } from '../metal/hosts/types.ts';
import { ROOT, RUN, tmp } from './helpers.ts';

const NAME = `yaasb-${RUN}-x`;
const offer = (o: Partial<Offer> = {}): Offer => ({ plan: 'p', location: 'l', cpu: 'c', threads: 16, memGiB: 64, currency: 'USD', hourly: 1, setupFee: 0, priceSource: 'api', ...o });
const want: Want = { minMemGiB: 32, minThreads: 8, maxHourlyUsd: 5, allowSetupFee: false, plan: null, location: null };

describe('choosing a server', () => {
  it('takes the cheapest that is big enough, and skips setup fees unless allowed', () => {
    const all = [offer({ plan: 'small', memGiB: 16, hourly: 0.1 }), offer({ plan: 'fee', hourly: 0.2, setupFee: 49 }), offer({ plan: 'slow', threads: 4, hourly: 0.3 }), offer({ plan: 'right', hourly: 0.6 }), offer({ plan: 'dear', hourly: 9 })];
    expect(choose(all, want)?.plan).toBe('right');
    expect(choose(all, { ...want, plan: 'fee', allowSetupFee: true })?.plan).toBe('fee');
    expect(choose(all, { ...want, plan: 'fee' })).toBeNull();
  });
  it('treats euros as dearer than dollars', () => {
    expect(choose([offer({ plan: 'eur', currency: 'EUR', hourly: 1 }), offer({ plan: 'usd', hourly: 1.1 })], want)?.plan).toBe('usd');
  });
});

/** A server company in memory. */
class FakeHost implements HostProvider {
  id = 'latitude';
  name = 'fake';
  stub = false;
  billing = '';
  envVars = [];
  sources = [];
  servers = new Map<string, string>();
  keysDeleted: string[] = [];
  orders = 0;
  f: { orderLost?: boolean; orderFails?: boolean; states?: (HostState | Error)[]; deleteFails?: number; never?: boolean };
  constructor(f: FakeHost['f'] = {}) {
    this.f = f;
  }
  async offers(): Promise<Offer[]> {
    return [offer()];
  }
  async order(s: OrderSpec): Promise<string> {
    this.orders++;
    if (this.f.orderFails) throw new ProviderError('out of stock', { httpStatus: 422 });
    this.servers.set('s1', s.name);
    if (this.f.orderLost) throw new ProviderError('connection reset');
    return 's1';
  }
  async get(): Promise<HostState> {
    const s = this.f.states?.shift();
    if (s instanceof Error) throw s;
    return s ?? { status: this.f.never ? 'pending' : 'ready', ip: '192.0.2.1', user: null, detail: 'on' };
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    if ((this.f.deleteFails ?? 0) > 0) {
      this.f.deleteFails = (this.f.deleteFails as number) - 1;
      throw new ProviderError('HTTP 500');
    }
    this.servers.delete(ref.id);
  }
  async deleteKey(n: string): Promise<void> {
    this.keysDeleted.push(n);
  }
  async listOwned(): Promise<ResourceRef[]> {
    return [...this.servers].map(([id, name]) => ({ provider: this.id, kind: 'sandbox', id, name, runId: RUN }));
  }
}
class FakeRemote implements Remote {
  cmds: string[] = [];
  fail: RegExp | null;
  onRun: () => void = () => undefined;
  constructor(fail: RegExp | null = null) {
    this.fail = fail;
  }
  async reachable(): Promise<string> {
    return 'ubuntu';
  }
  async run(_ip: string, _u: string, cmd: string): Promise<{ code: number; tail: string }> {
    this.cmds.push(cmd);
    this.onRun();
    return { code: this.fail?.test(cmd) ? 1 : 0, tail: 'out' };
  }
  async sendRepo(): Promise<{ code: number; tail: string }> {
    return { code: 0, tail: '' };
  }
  async fetchResults(): Promise<{ code: number; tail: string }> {
    this.cmds.push('fetch');
    return { code: 0, tail: '' };
  }
}
function setup(p: FakeHost, remote = new FakeRemote(), over: Partial<CheckDeps> = {}) {
  const dir = tmp();
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const budget = new Budget(join(dir, 'spend.jsonl'), { runUsd: 5, providerUsd: 5, dayUsd: 99 }, RUN, false);
  const d: CheckDeps = { runId: RUN, name: NAME, publicKey: 'ssh-ed25519 AAAA x', remote, ledger, budget, want, maxHours: 2, bench: null, resultsDir: dir, harness: 'h', signal: new AbortController().signal, log: () => undefined, pollMs: 5, ...over };
  return { p, remote, ledger, budget, d };
}

describe('renting, checking and deleting a server', () => {
  it('runs every check, deletes the server and its key, and settles the real cost', async () => {
    const s = setup(new FakeHost());
    const r = await checkHost(s.p, s.d);
    expect(r).toMatchObject({ result: 'passed', deleted: true, server_id: 's1', billed_hours_estimate: 1, cost_estimate: { amount: 1, currency: 'USD' } });
    expect(r.steps.map((x) => x.step)).toEqual(['KVM is available', 'copy the benchmark', 'install tools', 'set up Firecracker and the guest image', 'microVM conformance test']);
    expect(s.p.servers.size).toBe(0);
    expect(s.p.keysDeleted).toEqual([NAME]);
    expect(s.ledger.open()).toEqual([]);
    expect(s.budget.runTotal()).toBe(1);
  });
  it('can also run the benchmark, at the price of this server', async () => {
    const s = setup(new FakeHost(), undefined, { bench: { eurUsd: 1.1 } });
    expect((await checkHost(s.p, s.d)).result).toBe('passed');
    expect(s.remote.cmds.join()).toContain('--server-monthly 730.00');
    expect(s.remote.cmds.at(-1)).toBe('fetch');
  });
  it('deletes the server when a check fails', async () => {
    const s = setup(new FakeHost(), new FakeRemote(/remote-setup/));
    expect(await checkHost(s.p, s.d)).toMatchObject({ result: 'failed', reason: 'install tools failed', deleted: true });
    expect(s.p.servers.size).toBe(0);
  });
  it('finds and deletes a server whose order answer was lost, without ordering twice', async () => {
    const s = setup(new FakeHost({ orderLost: true }));
    expect(await checkHost(s.p, s.d)).toMatchObject({ result: 'failed', server_id: 's1', deleted: true });
    expect(s.p.orders).toBe(1);
    expect(s.p.servers.size).toBe(0);
  });
  it('charges nothing for an order that was refused', async () => {
    const s = setup(new FakeHost({ orderFails: true }));
    expect(await checkHost(s.p, s.d)).toMatchObject({ result: 'failed', reason: expect.stringContaining('out of stock') as string, server_id: null, cost_estimate: { amount: 0 } });
    expect(s.budget.runTotal()).toBe(0);
  });
  it('rides out a bad answer while waiting, but stops on a failed deployment', async () => {
    const ok = setup(new FakeHost({ states: [new ProviderError('HTTP 502'), { status: 'pending', ip: null, user: null, detail: 'deploying' }] }));
    expect((await checkHost(ok.p, ok.d)).result).toBe('passed');
    const bad = setup(new FakeHost({ states: [{ status: 'failed', ip: null, user: null, detail: 'failed_deployment' }] }));
    expect(await checkHost(bad.p, bad.d)).toMatchObject({ result: 'failed', reason: expect.stringContaining('failed_deployment') as string, deleted: true });
  });
  it('gives up and deletes at the time limit, and when interrupted', async () => {
    const slow = setup(new FakeHost({ never: true }), undefined, { maxHours: 0.00002 });
    expect(await checkHost(slow.p, slow.d)).toMatchObject({ result: 'failed', reason: expect.stringContaining('took longer') as string, deleted: true });
    const c = new AbortController();
    const cut = setup(new FakeHost(), undefined, { signal: c.signal });
    cut.remote.onRun = () => c.abort();
    expect(await checkHost(cut.p, cut.d)).toMatchObject({ result: 'failed', reason: 'interrupted', deleted: true });
    expect(cut.p.servers.size).toBe(0);
  });
  it('keeps trying to delete', async () => {
    const s = setup(new FakeHost({ deleteFails: 3 }));
    expect((await checkHost(s.p, s.d)).deleted).toBe(true);
  });
  it('shouts when it cannot delete, keeps the money reserved, and hosts-reap finishes the job', async () => {
    const s = setup(new FakeHost({ deleteFails: 20 }));
    const r = await checkHost(s.p, s.d);
    expect(r).toMatchObject({ result: 'failed', deleted: false });
    expect(r.reason).toMatch(/MAY STILL BE BILLING: s1/);
    expect(s.budget.runTotal()).toBe(2);
    await reap(s.ledger, new Map([['latitude', s.p]]), { dryRun: false, log: () => undefined });
    expect(s.p.servers.size).toBe(0);
    expect(s.ledger.open()).toEqual([]);
  });
  it('orders nothing when the worst case is over budget', async () => {
    const s = setup(new FakeHost(), undefined, { maxHours: 6 });
    expect((await checkHost(s.p, s.d)).reason).toMatch(/cap \$5 would be exceeded/);
    expect(s.p.orders).toBe(0);
  });
  it('skips the DEDICAT stub without any network call', async () => {
    const net = vi.spyOn(globalThis, 'fetch');
    const s = setup(new FakeHost());
    expect(await checkHost(new Dedicat(), s.d)).toMatchObject({ result: 'skipped', server_id: null });
    expect(net).not.toHaveBeenCalled();
    net.mockRestore();
  });
});

interface Hit {
  method: string;
  url: string;
  headers: Record<string, unknown>;
  body: string;
}
type Route = (h: Hit) => unknown;
/** A mock of the documented API. A route returning a number sends that status. */
async function mock(routes: Record<string, Route>): Promise<{ base: string; hits: Hit[]; close: () => void }> {
  const hits: Hit[] = [];
  const srv = createServer((q, a) => {
    let body = '';
    q.on('data', (x) => (body += String(x))).on('end', () => {
      const h: Hit = { method: q.method ?? '', url: decodeURIComponent(q.url ?? ''), headers: q.headers, body };
      hits.push(h);
      const r = routes[`${h.method} ${h.url}`];
      const v = r ? r(h) : 404;
      if (typeof v === 'number' && h.url !== '/auth/time') a.writeHead(v).end('{"error":{"code":"X"}}');
      else a.writeHead(200).end(v === null ? '' : JSON.stringify(v));
    });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  return { base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, hits, close: () => srv.close() };
}

/** These follow each provider's docs. They show we send what the docs say, not that the live API agrees. */
describe('provider requests', () => {
  afterEach(() => vi.unstubAllEnvs());
  const spec = (o: Partial<Offer>): OrderSpec => ({ name: NAME, publicKey: 'ssh-ed25519 AAAA x', offer: offer(o) });

  it('Latitude.sh', async () => {
    vi.stubEnv('LATITUDESH_BEARER', 'tok');
    vi.stubEnv('LATITUDESH_PROJECT', 'proj_1');
    const m = await mock({
      'GET /plans?filter[in_stock]=true&filter[gpu]=false': () => ({ data: [{ attributes: { slug: 'm4-metal-small', specs: { cpu: { type: 'EPYC', cores: 6, count: 1 }, memory: { total: 64 } }, regions: [{ locations: { in_stock: ['DAL', 'NYC'] }, pricing: { USD: { hour: 0.5 } } }, { locations: { in_stock: ['SAO'] }, pricing: { BRL: { hour: 3 } } }] } }] }),
      'POST /ssh_keys': () => ({ data: { id: 'ssh_1' } }),
      'POST /servers': () => ({ data: { id: 'sv_abc', attributes: { status: 'deploying' } } }),
      'GET /servers/sv_abc': () => ({ data: { id: 'sv_abc', attributes: { status: 'on', primary_ipv4: '192.0.2.7' } } }),
      [`GET /servers?filter[hostname][prefix]=yaasb-${RUN}-&page[size]=100`]: () => ({ data: [{ id: 'sv_abc', attributes: { hostname: NAME } }, { id: 'sv_other', attributes: { hostname: 'production' } }] }),
      'DELETE /servers/sv_abc': () => null,
      'GET /ssh_keys?page[size]=100': () => ({ data: [{ id: 'ssh_1', attributes: { name: NAME } }, { id: 'ssh_9', attributes: { name: 'laptop' } }] }),
      'DELETE /ssh_keys/ssh_1': () => null,
    });
    const p = new Latitude(m.base);
    expect(await p.offers()).toEqual([offer({ plan: 'm4-metal-small', location: 'DAL', cpu: 'EPYC', threads: 12, hourly: 0.5 }), offer({ plan: 'm4-metal-small', location: 'NYC', cpu: 'EPYC', threads: 12, hourly: 0.5 })]);
    expect(await p.order(spec({ plan: 'm4-metal-small', location: 'DAL' }))).toBe('sv_abc');
    expect(JSON.parse(m.hits.find((h) => h.url === '/servers')?.body ?? '')).toEqual({ data: { type: 'servers', attributes: { project: 'proj_1', plan: 'm4-metal-small', site: 'DAL', operating_system: 'ubuntu_24_04_x64_lts', hostname: NAME, ssh_keys: ['ssh_1'], billing: 'hourly' } } });
    expect(await p.get('sv_abc')).toMatchObject({ status: 'ready', ip: '192.0.2.7' });
    expect((await p.listOwned(RUN)).map((x) => x.id)).toEqual(['sv_abc']);
    await p.destroy({ id: 'sv_abc' });
    await p.deleteKey(NAME);
    expect(m.hits.filter((h) => h.method === 'DELETE').map((h) => h.url)).toEqual(['/servers/sv_abc', '/ssh_keys/ssh_1']);
    expect(m.hits.every((h) => h.headers['authorization'] === 'Bearer tok')).toBe(true);
    m.close();
  });

  it('OVHcloud, with correct signatures', async () => {
    for (const [k, v] of Object.entries({ OVH_APPLICATION_KEY: 'ak', OVH_APPLICATION_SECRET: 'as', OVH_CONSUMER_KEY: 'ck', OVH_PROJECT_ID: 'pid' })) vi.stubEnv(k, v);
    const P = '/cloud/project/pid';
    const flavor = { id: 'f1', name: 'bm-s1', region: 'GRA', available: true, quota: 5, ram: 32768, vcpus: 8 };
    const m = await mock({
      'GET /auth/time': () => 1_700_000_000,
      [`GET ${P}/flavor`]: () => [flavor, { ...flavor, id: 'vm', name: 'b3-8' }, { ...flavor, id: 'f2', name: 'bm-m1', quota: 0 }],
      [`GET ${P}/image?osType=baremetal-linux&region=GRA`]: () => [{ id: 'i1', name: 'Baremetal - Ubuntu 24.04', status: 'active' }],
      [`POST ${P}/sshkey`]: () => ({ id: 'k1' }),
      [`POST ${P}/instance`]: () => ({ id: 'in1' }),
      [`GET ${P}/instance/in1`]: () => ({ id: 'in1', name: NAME, status: 'ACTIVE', image: { user: 'ubuntu' }, ipAddresses: [{ ip: '10.0.0.1', type: 'private', version: 4 }, { ip: '192.0.2.8', type: 'public', version: 4 }] }),
      [`GET ${P}/instance`]: () => [{ id: 'in1', name: NAME, status: 'ACTIVE' }, { id: 'in2', name: 'production', status: 'ACTIVE' }],
      [`DELETE ${P}/instance/in1`]: () => 404,
    });
    const p = new Ovh(m.base);
    expect(await p.offers()).toEqual([offer({ plan: 'f1', location: 'GRA', cpu: 'bm-s1', threads: 8, memGiB: 32, hourly: 0.545, priceSource: 'price list' })]);
    expect(await p.order(spec({ plan: 'f1', location: 'GRA' }))).toBe('in1');
    const o = m.hits.find((h) => h.method === 'POST' && h.url.endsWith('/instance')) as Hit;
    expect(JSON.parse(o.body)).toEqual({ name: NAME, flavorId: 'f1', imageId: 'i1', region: 'GRA', sshKeyId: 'k1', monthlyBilling: false });
    const at = String(o.headers['x-ovh-timestamp']);
    expect(Number(at)).toBeGreaterThanOrEqual(1_700_000_000);
    expect(o.headers['x-ovh-signature']).toBe('$1$' + createHash('sha1').update(`as+ck+POST+${m.base}${P}/instance+${o.body}+${at}`).digest('hex'));
    expect(JSON.stringify(o.headers)).not.toContain('"as"');
    expect(await p.get('in1')).toMatchObject({ status: 'ready', ip: '192.0.2.8', user: 'ubuntu' });
    expect((await p.listOwned(RUN)).map((x) => x.id)).toEqual(['in1']);
    await p.destroy({ id: 'in1' });
    m.close();
  });

  it('phoenixNAP: signs in once, adds the IP price, and deletes the IP block with the server', async () => {
    vi.stubEnv('PNAP_CLIENT_ID', 'id');
    vi.stubEnv('PNAP_CLIENT_SECRET', 'sec');
    let status = 'powered-on';
    const plan = (location: string, pricingModel: string, price: number) => ({ location, pricingModel, price, priceUnit: 'HOUR' });
    const own = () => ({ id: 'srv-1', hostname: NAME, status, publicIpAddresses: ['2001:db8::1', '192.0.2.10'] });
    const m = await mock({
      'POST /auth/realms/BMC/protocol/openid-connect/token': () => ({ access_token: 'jwt', expires_in: 1800 }),
      'GET /billing/v1/products?productCategory=SERVER': () => [{ productCode: 's1.c1.small', metadata: { ramInGb: 64, cpu: 'E-2276G', cpuCount: 1, coresPerCpu: 6 }, plans: [plan('PHX', 'HOURLY', 0.16), plan('ASH', 'HOURLY', 0.16), plan('PHX', 'ONE_MONTH_RESERVATION', 0.1)] }],
      'GET /billing/v1/product-availability?productCategory=SERVER&minQuantity=1&showOnlyMinQuantityAvailable=true': () => [{ productCode: 's1.c1.small', locationAvailabilityDetails: [{ location: 'PHX', availableQuantity: 3 }, { location: 'ASH', availableQuantity: 0 }] }],
      'POST /bmc/v1/ssh-keys': () => ({ id: 'k1' }),
      'POST /bmc/v1/servers': () => ({ id: 'srv-1' }),
      'GET /bmc/v1/servers/srv-1': own,
      'GET /bmc/v1/servers': () => [own(), { id: 'srv-2', hostname: 'production', status: 'powered-on' }],
      'POST /bmc/v1/servers/srv-1/actions/deprovision': () => ((status = 'deleting'), { result: 'ok' }),
    });
    const p = new PhoenixNap(m.base, m.base);
    expect(await p.offers()).toEqual([offer({ plan: 's1.c1.small', location: 'PHX', cpu: 'E-2276G', threads: 12, hourly: 0.167 })]);
    expect(await p.order(spec({ plan: 's1.c1.small', location: 'PHX' }))).toBe('srv-1');
    expect(JSON.parse(m.hits.at(-1)?.body ?? '')).toEqual({ hostname: NAME, os: 'ubuntu/noble', type: 's1.c1.small', location: 'PHX', pricingModel: 'HOURLY', installDefaultSshKeys: false, sshKeyIds: ['k1'] });
    expect(await p.get('srv-1')).toMatchObject({ status: 'ready', ip: '192.0.2.10' });
    await p.destroy({ id: 'srv-1' });
    expect(JSON.parse(m.hits.at(-1)?.body ?? '')).toEqual({ deleteIpBlocks: true });
    // Still being deleted: it must stay on the list, and must not be deleted twice.
    expect((await p.listOwned(RUN)).map((x) => x.id)).toEqual(['srv-1']);
    await p.destroy({ id: 'srv-1' });
    expect(m.hits.filter((h) => h.url.endsWith('deprovision'))).toHaveLength(1);
    expect(m.hits.filter((h) => h.url.endsWith('/token'))).toHaveLength(1);
    m.close();
  });

  it('Hetzner: auction order, recognized by its key, cancelled at once', async () => {
    vi.stubEnv('HETZNER_ROBOT_USER', 'u');
    vi.stubEnv('HETZNER_ROBOT_PASSWORD', 'p');
    const T = '/order/server_market/transaction';
    let state = { id: 'B1', status: 'in process', server_number: null as number | null, server_ip: null as string | null, authorized_key: [{ key: { name: NAME } }] };
    let cancelled = false;
    const product = { id: 77, name: 'SB', cpu: 'i7', memory_size: 64, datacenter: 'FSN1', dist: ['Rescue system', 'Ubuntu 24.04 LTS base'], price_hourly: '0.0600', price_setup: '0.0000' };
    const m = await mock({
      'GET /order/server_market/product': () => [{ product }, { product: { ...product, id: 78, price_hourly: null } }],
      'POST /key': () => ({ key: { fingerprint: 'aa:bb' } }),
      [`POST ${T}`]: () => ({ transaction: state }),
      [`GET ${T}/B1`]: () => ({ transaction: state }),
      [`GET ${T}`]: () => [{ transaction: state }, { transaction: { ...state, id: 'B0', authorized_key: [{ key: { name: 'laptop' } }] } }],
      'GET /server/321': () => ({ server: { cancelled } }),
      'GET /server/321/cancellation': () => ({ cancellation: { reservation_possible: true } }),
      'POST /server/321/cancellation': () => ((cancelled = true), { cancellation: {} }),
    });
    const p = new Hetzner(m.base);
    expect(await p.offers()).toEqual([offer({ plan: '77', location: 'FSN1', cpu: 'i7', threads: null, currency: 'EUR', hourly: 0.06 })]);
    await p.dryRun(spec({ plan: '77' }));
    expect(m.hits.at(-1)?.body).toContain('test=true');
    expect(await p.order(spec({ plan: '77' }))).toBe('B1');
    const body = new URLSearchParams(m.hits.at(-1)?.body);
    expect(Object.fromEntries(body)).toEqual({ product_id: '77', 'authorized_key[]': 'aa:bb', dist: 'Ubuntu 24.04 LTS base', lang: 'en', 'addon[]': 'primary_ipv4' });
    // Not delivered yet: it cannot be cancelled, and it must still be listed.
    await expect(p.destroy({ id: 'B1' })).rejects.toThrow(/still in process/);
    expect((await p.listOwned(RUN)).map((x) => x.id)).toEqual(['B1']);
    state = { ...state, status: 'ready', server_number: 321, server_ip: '192.0.2.9' };
    expect(await p.get('B1')).toMatchObject({ status: 'ready', ip: '192.0.2.9', user: 'root' });
    await p.destroy({ id: 'B1' });
    expect(m.hits.at(-1)?.body).toBe('cancellation_date=now&reserve_location=false');
    expect(await p.listOwned(RUN)).toEqual([]);
    m.close();
  });
});

describe('metal command line', () => {
  const cli = (args: string[], env: Record<string, string> = {}): string => {
    try {
      return execFileSync(process.execPath, [join(ROOT, 'metal', 'main.ts'), ...args, '--results', tmp()], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: 'pipe' });
    } catch (e) {
      const x = e as { stdout: string; stderr: string };
      return x.stdout + x.stderr;
    }
  };
  it('orders nothing without --live, a budget and keys', () => {
    expect(cli(['check', '--on', 'latitude'])).toMatch(/Add --live/);
    expect(cli(['check', '--on', 'latitude', '--live'])).toMatch(/needs --budget/);
    expect(cli(['check', '--on', 'latitude', '--live', '--budget', '5'])).toMatch(/needs LATITUDESH_BEARER/);
    expect(cli(['check', '--on', 'nope', '--live'])).toMatch(/Unknown provider/);
  });
  it('lists every provider', () => {
    expect([...HOSTS.keys()]).toEqual(['latitude', 'ovh', 'hetzner', 'phoenixnap', 'dedicat']);
    expect(cli(['hosts'])).toMatch(/dedicat.*STUB/);
  });
});
