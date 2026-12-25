import { errorFacts, ProviderError } from '../../core/errors.ts';
import { ownedBy, type ResourceRef } from '../../core/types.ts';
import { gone, isNotFound, needEnv } from '../../providers/common.ts';
import { send } from './http.ts';
import type { HostProvider, HostState, Offer, OrderSpec } from './types.ts';

interface Product {
  id: number;
  name: string;
  cpu: string;
  memory_size: number;
  datacenter: string | null;
  dist: string[];
  price_hourly: string | null;
  price_setup: string | null;
}
interface Transaction {
  id: string;
  status: 'ready' | 'in process' | 'cancelled';
  server_number: number | null;
  server_ip: string | null;
  authorized_key: { key: { name: string } }[];
}

/**
 * UNVERIFIED: written from Hetzner's Robot webservice docs. Never run live.
 *
 * Orders from the Server Auction, because those servers have no setup fee. New standard servers cost at
 * least EUR 49 to set up, which makes no sense for a one-hour check.
 *
 * An order has no name, so ours are recognized by the SSH key that was made for them. That also finds an
 * order whose answer got lost.
 */
export class Hetzner implements HostProvider {
  readonly id = 'hetzner';
  readonly name = 'Hetzner Server Auction';
  readonly stub = false;
  readonly billing = 'Hourly, rounded up to full hours, from when you get access. Auction servers have no setup fee. Cancelling takes effect at once.';
  readonly envVars = ['HETZNER_ROBOT_USER', 'HETZNER_ROBOT_PASSWORD'] as const;
  readonly sources = ['https://robot.hetzner.com/doc/webservice/en.html', 'https://docs.hetzner.com/robot/general/server-auction-faqs/', 'https://docs.hetzner.com/accounts-panel/accounts/payment-faq/'];
  private readonly base: string;
  constructor(base = 'https://robot-ws.your-server.de') {
    this.base = base;
  }

  private call<T>(what: string, method: string, path: string, form?: [string, string][]): Promise<T> {
    const auth = Buffer.from(`${needEnv('HETZNER_ROBOT_USER')}:${needEnv('HETZNER_ROBOT_PASSWORD')}`).toString('base64');
    return send<T>(what, method, this.base + path, { Authorization: `Basic ${auth}`, Accept: 'application/json', ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, form && new URLSearchParams(form).toString());
  }

  private async products(): Promise<Product[]> {
    return (await this.call<{ product: Product }[]>('list auction servers', 'GET', '/order/server_market/product')).map((x) => x.product);
  }
  async offers(): Promise<Offer[]> {
    return (await this.products()).flatMap((p): Offer[] => {
      const hourly = Number(p.price_hourly);
      if (!p.price_hourly || !(hourly > 0) || !p.dist.some(isUbuntu)) return [];
      return [{ plan: String(p.id), location: p.datacenter ?? 'unknown', cpu: p.cpu, threads: null, memGiB: p.memory_size, currency: 'EUR', hourly, setupFee: Number(p.price_setup ?? 0), priceSource: 'api' }];
    });
  }

  private async place(s: OrderSpec, test: boolean): Promise<Transaction> {
    const p = (await this.products()).find((x) => String(x.id) === s.offer.plan);
    const dist = p?.dist.find(isUbuntu);
    if (!p || !dist) throw new ProviderError(`Auction server ${s.offer.plan} is gone. Try again`);
    const k = await this.call<{ key: { fingerprint: string } }>('add SSH key', 'POST', '/key', [['name', s.name], ['data', s.publicKey]]);
    const form: [string, string][] = [['product_id', s.offer.plan], ['authorized_key[]', k.key.fingerprint], ['dist', dist], ['lang', 'en'], ['addon[]', 'primary_ipv4']];
    // A comment would send the order to a person, so there is none.
    if (test) form.push(['test', 'true']);
    return (await this.call<{ transaction: Transaction }>(test ? 'test order' : 'order server', 'POST', '/order/server_market/transaction', form)).transaction;
  }
  async order(s: OrderSpec): Promise<string> {
    return (await this.place(s, false)).id;
  }
  async dryRun(s: OrderSpec): Promise<string> {
    const t = await this.place(s, true);
    return `Hetzner accepted a test order (${t.status}). Nothing was bought.`;
  }

  private async transaction(id: string): Promise<Transaction> {
    return (await this.call<{ transaction: Transaction }>('get order', 'GET', `/order/server_market/transaction/${encodeURIComponent(id)}`)).transaction;
  }
  async get(id: string): Promise<HostState> {
    const t = await this.transaction(id);
    return { status: t.status === 'ready' && t.server_ip ? 'ready' : t.status === 'cancelled' ? 'failed' : 'pending', ip: t.server_ip, user: 'root', detail: t.status };
  }
  /** null once the server is gone or cancelled. */
  private async server(n: number): Promise<{ cancelled: boolean } | null> {
    try {
      return (await this.call<{ server: { cancelled: boolean } }>('get server', 'GET', `/server/${n}`)).server;
    } catch (e) {
      if (isNotFound(e) || errorFacts(e).code === 'SERVER_NOT_FOUND') return null;
      throw e;
    }
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    const t = await this.transaction(ref.id);
    if (t.status === 'cancelled') return;
    if (t.server_number === null) throw new ProviderError(`Order ${ref.id} is still in process, and Hetzner has no way to cancel it by API before delivery. Run "pnpm metal hosts-reap" later`);
    const s = await this.server(t.server_number);
    if (!s || s.cancelled) return;
    const path = `/server/${t.server_number}/cancellation`;
    const c = await this.call<{ cancellation: { reservation_possible: boolean } }>('read cancellation', 'GET', path);
    await this.call('cancel server', 'POST', path, [['cancellation_date', 'now'], ...(c.cancellation.reservation_possible ? [['reserve_location', 'false'] as [string, string]] : [])]);
  }
  async deleteKey(name: string): Promise<void> {
    let keys: { key: { name: string; fingerprint: string } }[];
    try {
      keys = await this.call('list SSH keys', 'GET', '/key');
    } catch (e) {
      // The API answers 404 when there are no keys at all.
      if (isNotFound(e)) return;
      throw e;
    }
    for (const { key } of keys.filter((x) => x.key.name === name)) await gone('delete SSH key', () => this.call('delete SSH key', 'DELETE', `/key/${encodeURIComponent(key.fingerprint)}`));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    let all: { transaction: Transaction }[];
    try {
      all = await this.call('list orders', 'GET', '/order/server_market/transaction');
    } catch (e) {
      if (isNotFound(e)) return [];
      throw e;
    }
    const out: ResourceRef[] = [];
    for (const { transaction: t } of all) {
      const name = t.authorized_key.map((k) => k.key.name).find((n) => ownedBy(runId, n));
      if (!name || t.status === 'cancelled') continue;
      const s = t.server_number === null ? { cancelled: false } : await this.server(t.server_number);
      if (s && !s.cancelled) out.push({ provider: this.id, kind: 'sandbox', id: t.id, name, runId });
    }
    return out;
  }
}

const isUbuntu = (d: string): boolean => /ubuntu 24\.04/i.test(d);
