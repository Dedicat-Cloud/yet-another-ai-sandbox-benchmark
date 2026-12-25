import { ProviderError } from '../../core/errors.ts';
import { ownedBy, resourcePrefix, type ResourceRef } from '../../core/types.ts';
import { gone, needEnv } from '../../providers/common.ts';
import { send } from './http.ts';
import type { HostProvider, HostState, Offer, OrderSpec } from './types.ts';

interface Plan {
  attributes: {
    slug: string;
    specs?: { cpu?: { type?: string; cores?: number; count?: number }; memory?: { total?: number }; gpu?: { count?: number } };
    regions?: { locations?: { in_stock?: string[] }; pricing?: Record<string, { hour?: number | null }> }[];
  };
}
interface Server {
  id: string;
  attributes: { hostname?: string; status?: string; primary_ipv4?: string | null };
}

/** UNVERIFIED: written from the Latitude.sh API reference and its TypeScript SDK 0.9.5. Never run live. */
export class Latitude implements HostProvider {
  readonly id = 'latitude';
  readonly name = 'Latitude.sh';
  readonly stub = false;
  readonly billing = 'Hourly, no setup fee. Billing starts when the server is on. A powered-off server is still billed; only deleting it stops the charge.';
  readonly envVars = ['LATITUDESH_BEARER', 'LATITUDESH_PROJECT'] as const;
  readonly sources = ['https://www.latitude.sh/docs/api-reference/create-server', 'https://www.latitude.sh/docs/api-reference/get-plans.md', 'https://www.latitude.sh/docs/servers/deploying-a-server', 'https://www.latitude.sh/docs/servers/power-management'];
  private readonly base: string;
  constructor(base = 'https://api.latitude.sh') {
    this.base = base;
  }

  private call<T>(what: string, method: string, path: string, body?: object): Promise<T> {
    return send<T>(what, method, this.base + path, { Authorization: `Bearer ${needEnv('LATITUDESH_BEARER')}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body && JSON.stringify(body));
  }

  async offers(): Promise<Offer[]> {
    const r = await this.call<{ data: Plan[] }>('list plans', 'GET', '/plans?filter[in_stock]=true&filter[gpu]=false');
    return r.data.flatMap(({ attributes: a }) =>
      a.specs?.gpu?.count ? [] : (a.regions ?? []).flatMap((g) => {
        const hourly = g.pricing?.['USD']?.hour;
        if (!hourly) return [];
        const cpu = a.specs?.cpu;
        return (g.locations?.in_stock ?? []).map((site): Offer => ({
          plan: a.slug, location: site, cpu: cpu?.type ?? 'unknown', threads: cpu?.cores ? cpu.cores * (cpu.count ?? 1) * 2 : null, memGiB: a.specs?.memory?.total ?? 0,
          currency: 'USD', hourly, setupFee: 0, priceSource: 'api',
        }));
      }),
    );
  }

  async order(s: OrderSpec): Promise<string> {
    const key = await this.call<{ data: { id: string } }>('add SSH key', 'POST', '/ssh_keys', { data: { type: 'ssh_keys', attributes: { name: s.name, public_key: s.publicKey } } });
    const r = await this.call<{ data: Server }>('order server', 'POST', '/servers', {
      data: { type: 'servers', attributes: { project: needEnv('LATITUDESH_PROJECT'), plan: s.offer.plan, site: s.offer.location, operating_system: 'ubuntu_24_04_x64_lts', hostname: s.name, ssh_keys: [key.data.id], billing: 'hourly' } },
    });
    return r.data.id;
  }

  async get(id: string): Promise<HostState> {
    const { attributes: a } = (await this.call<{ data: Server }>('get server', 'GET', `/servers/${encodeURIComponent(id)}`)).data;
    const st = a.status ?? 'unknown';
    return { status: st === 'on' && a.primary_ipv4 ? 'ready' : st === 'failed_deployment' ? 'failed' : 'pending', ip: a.primary_ipv4 ?? null, user: null, detail: st };
  }

  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    if (!/^sv_[A-Za-z0-9]+$/.test(ref.id)) throw new ProviderError(`Odd server ID ${ref.id}`);
    await gone('delete server', () => this.call('delete server', 'DELETE', `/servers/${ref.id}`));
  }
  async deleteKey(name: string): Promise<void> {
    const r = await this.call<{ data: { id: string; attributes: { name?: string } }[] }>('list SSH keys', 'GET', '/ssh_keys?page[size]=100');
    for (const k of r.data.filter((x) => x.attributes.name === name)) await gone('delete SSH key', () => this.call('delete SSH key', 'DELETE', `/ssh_keys/${encodeURIComponent(k.id)}`));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    const r = await this.call<{ data: Server[] }>('list servers', 'GET', `/servers?filter[hostname][prefix]=${resourcePrefix(runId)}&page[size]=100`);
    return r.data.map((s): ResourceRef => ({ provider: this.id, kind: 'sandbox', id: s.id, name: s.attributes.hostname ?? '', runId })).filter((x) => ownedBy(runId, x.name));
  }
}
