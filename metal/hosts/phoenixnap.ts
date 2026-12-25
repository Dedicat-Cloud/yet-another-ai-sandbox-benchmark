import { ProviderError } from '../../core/errors.ts';
import { ownedBy, type ResourceRef } from '../../core/types.ts';
import { gone, isNotFound, needEnv } from '../../providers/common.ts';
import { send } from './http.ts';
import type { HostProvider, HostState, Offer, OrderSpec } from './types.ts';

interface Product {
  productCode: string;
  metadata?: { ramInGb: number; cpu: string; cpuCount: number; coresPerCpu: number };
  plans?: { location: string; pricingModel: string; price: number; priceUnit: string }[];
}
interface Availability {
  productCode: string;
  locationAvailabilityDetails: { location: string; availableQuantity: number }[];
}
interface Server {
  id: string;
  hostname: string;
  status: string;
  publicIpAddresses?: string[];
}

/** Every server gets a /31 public block: two addresses at $0.0035 an hour each, billed apart from the server. */
const IP_HOURLY = 0.007;

/** UNVERIFIED: written from phoenixNAP's docs and its Python SDK 2.4.0. Never run live. */
export class PhoenixNap implements HostProvider {
  readonly id = 'phoenixnap';
  readonly name = 'phoenixNAP Bare Metal Cloud';
  readonly stub = false;
  readonly billing = 'Hourly, at least one hour, rounded up to full hours. Powering off does not stop the charge. The public IP block is billed separately until it is deleted too.';
  readonly envVars = ['PNAP_CLIENT_ID', 'PNAP_CLIENT_SECRET'] as const;
  readonly sources = ['https://phoenixnap.com/kb/phoenixnap-bare-metal-cloud-billing-models', 'https://phoenixnap.com/bare-metal-cloud/instances', 'https://phoenixnap.com/kb/bmc-server-management-via-api', 'https://pypi.org/project/pnap-bmc-api/', 'https://pkg.go.dev/github.com/phoenixnap/go-sdk-bmc/billingapi/v3'];
  private readonly base: string;
  private readonly auth: string;
  private token: { value: string; until: number } | null = null;
  constructor(base = 'https://api.phoenixnap.com', auth = 'https://auth.phoenixnap.com') {
    this.base = base;
    this.auth = auth;
  }

  /** Tokens are short-lived and a check can take hours, so renew a minute early. */
  private async bearer(): Promise<string> {
    if (!this.token || Date.now() > this.token.until) {
      const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: needEnv('PNAP_CLIENT_ID'), client_secret: needEnv('PNAP_CLIENT_SECRET') });
      const t = await send<{ access_token: string; expires_in?: number }>('sign in', 'POST', `${this.auth}/auth/realms/BMC/protocol/openid-connect/token`, { 'Content-Type': 'application/x-www-form-urlencoded' }, form.toString());
      this.token = { value: t.access_token, until: Date.now() + Math.max(0, (t.expires_in ?? 60) - 60) * 1000 };
    }
    return this.token.value;
  }
  private async call<T>(what: string, method: string, path: string, body?: object): Promise<T> {
    return send<T>(what, method, this.base + path, { Authorization: `Bearer ${await this.bearer()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body && JSON.stringify(body));
  }

  async offers(): Promise<Offer[]> {
    const products = await this.call<Product[]>('list prices', 'GET', '/billing/v1/products?productCategory=SERVER');
    const stock = await this.call<Availability[]>('list stock', 'GET', '/billing/v1/product-availability?productCategory=SERVER&minQuantity=1&showOnlyMinQuantityAvailable=true');
    const has = new Set(stock.flatMap((a) => a.locationAvailabilityDetails.filter((l) => l.availableQuantity >= 1).map((l) => `${a.productCode}/${l.location}`)));
    return products.flatMap((p) => (p.plans ?? []).flatMap((x): Offer[] => {
      if (!p.metadata || x.pricingModel !== 'HOURLY' || x.priceUnit !== 'HOUR' || !(x.price > 0) || !has.has(`${p.productCode}/${x.location}`)) return [];
      const m = p.metadata;
      return [{ plan: p.productCode, location: x.location, cpu: m.cpu, threads: m.cpuCount * m.coresPerCpu * 2, memGiB: m.ramInGb, currency: 'USD', hourly: Number((x.price + IP_HOURLY).toFixed(6)), setupFee: 0, priceSource: 'api' }];
    }));
  }

  async order(s: OrderSpec): Promise<string> {
    const key = await this.call<{ id: string }>('add SSH key', 'POST', '/bmc/v1/ssh-keys', { default: false, name: s.name, key: s.publicKey });
    const r = await this.call<Server>('order server', 'POST', '/bmc/v1/servers', {
      hostname: s.name, os: 'ubuntu/noble', type: s.offer.plan, location: s.offer.location, pricingModel: 'HOURLY', installDefaultSshKeys: false, sshKeyIds: [key.id],
    });
    return r.id;
  }

  private server(id: string): Promise<Server> {
    if (!/^[A-Za-z0-9-]+$/.test(id)) throw new ProviderError(`Odd server ID ${id}`);
    return this.call<Server>('get server', 'GET', `/bmc/v1/servers/${id}`);
  }
  async get(id: string): Promise<HostState> {
    const s = await this.server(id);
    const ip = s.publicIpAddresses?.find((a) => /^\d+(\.\d+){3}$/.test(a)) ?? null;
    return { status: s.status === 'powered-on' && ip ? 'ready' : s.status === 'error' ? 'failed' : 'pending', ip, user: null, detail: s.status };
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    try {
      if ((await this.server(ref.id)).status === 'deleting') return;
    } catch (e) {
      if (isNotFound(e)) return;
      throw e;
    }
    // Without deleteIpBlocks the server goes but its addresses stay, and stay on the bill.
    await gone('delete server', () => this.call('delete server', 'POST', `/bmc/v1/servers/${ref.id}/actions/deprovision`, { deleteIpBlocks: true }));
  }
  async deleteKey(name: string): Promise<void> {
    const keys = await this.call<{ id: string; name: string }[]>('list SSH keys', 'GET', '/bmc/v1/ssh-keys');
    for (const k of keys.filter((x) => x.name === name)) await gone('delete SSH key', () => this.call('delete SSH key', 'DELETE', `/bmc/v1/ssh-keys/${encodeURIComponent(k.id)}`));
  }
  /** A server that is still `deleting` counts as there. */
  async listOwned(runId: string): Promise<ResourceRef[]> {
    const all = await this.call<Server[]>('list servers', 'GET', '/bmc/v1/servers');
    return all.filter((s) => ownedBy(runId, s.hostname)).map((s) => ({ provider: this.id, kind: 'sandbox', id: s.id, name: s.hostname, runId }));
  }
}
