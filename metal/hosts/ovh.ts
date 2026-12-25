import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ProviderError } from '../../core/errors.ts';
import { ownedBy, type ResourceRef } from '../../core/types.ts';
import { gone, needEnv } from '../../providers/common.ts';
import { send } from './http.ts';
import type { HostProvider, HostState, Offer, OrderSpec } from './types.ts';

const HOSTS: Record<string, string> = { 'ovh-eu': 'https://eu.api.ovh.com/1.0', 'ovh-ca': 'https://ca.api.ovh.com/1.0', 'ovh-us': 'https://api.us.ovhcloud.com/1.0' };

interface Flavor {
  id: string;
  name: string;
  region: string;
  available: boolean;
  quota: number;
  ram: number;
  vcpus: number;
}
interface Instance {
  id: string;
  name: string;
  status: string;
  region: string;
  image?: { user?: string };
  ipAddresses?: { ip: string; type: string; version: number }[];
}

/**
 * UNVERIFIED: written from OVHcloud's Node client 3.0.0 (signing) and its published API types. Never run live.
 *
 * Uses Public Cloud Metal Instances, which are whole servers billed by the hour. OVH's classic dedicated
 * servers are sold by the month, so they are not used.
 */
export class Ovh implements HostProvider {
  readonly id = 'ovh';
  readonly name = 'OVHcloud Metal Instances';
  readonly stub = false;
  readonly billing = 'Hourly until the instance is deleted. No setup fee stated.';
  readonly envVars = ['OVH_APPLICATION_KEY', 'OVH_APPLICATION_SECRET', 'OVH_CONSUMER_KEY', 'OVH_PROJECT_ID'] as const;
  readonly sources = ['https://www.ovhcloud.com/en/public-cloud/metal-instances/', 'https://docs.ovhcloud.com/en/guides/public-cloud/compute/getting-started', 'https://www.npmjs.com/package/@ovhcloud/node-ovh', 'https://www.npmjs.com/package/@ovh-api/cloud'];
  private readonly base: string | null;
  private skew: number | null = null;
  constructor(base: string | null = null) {
    this.base = base;
  }

  private async call<T>(what: string, method: string, path: string, body?: object): Promise<T> {
    const endpoint = process.env['OVH_ENDPOINT'] ?? 'ovh-eu';
    const base = this.base ?? HOSTS[endpoint];
    if (!base) throw new ProviderError(`OVH_ENDPOINT must be one of ${Object.keys(HOSTS).join(', ')}`);
    const [key, secret, consumer] = [needEnv('OVH_APPLICATION_KEY'), needEnv('OVH_APPLICATION_SECRET'), needEnv('OVH_CONSUMER_KEY')];
    const local = (): number => Math.round(Date.now() / 1000);
    this.skew ??= (await send<number>('get time', 'GET', `${base}/auth/time`, {})) - local();
    const at = String(local() + this.skew);
    const url = `${base}/cloud/project/${encodeURIComponent(needEnv('OVH_PROJECT_ID'))}${path}`;
    const json = body ? JSON.stringify(body) : '';
    const sig = '$1$' + createHash('sha1').update([secret, consumer, method, url, json, at].join('+')).digest('hex');
    return send<T>(what, method, url, { 'X-Ovh-Application': key, 'X-Ovh-Consumer': consumer, 'X-Ovh-Timestamp': at, 'X-Ovh-Signature': sig, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body && json);
  }

  async offers(): Promise<Offer[]> {
    const list = parse(readFileSync(join(import.meta.dirname, '..', '..', 'pricing', 'metal-2026-12-25.yaml'), 'utf8')) as { ovh: { hourly: Record<string, number> } };
    const flavors = await this.call<Flavor[]>('list flavors', 'GET', '/flavor');
    return flavors.flatMap((f): Offer[] => {
      // Only metal flavors we have a price for. The API does not return prices.
      const hourly = list.ovh.hourly[f.name.toLowerCase()];
      if (hourly === undefined || !f.available || f.quota < 1) return [];
      return [{ plan: f.id, location: f.region, cpu: f.name, threads: f.vcpus, memGiB: f.ram >= 1024 ? Math.round(f.ram / 1024) : f.ram, currency: 'USD', hourly, setupFee: 0, priceSource: 'price list' }];
    });
  }

  async order(s: OrderSpec): Promise<string> {
    const images = await this.call<{ id: string; name: string; status: string }[]>('list images', 'GET', `/image?osType=baremetal-linux&region=${encodeURIComponent(s.offer.location)}`);
    const image = images.find((i) => /ubuntu 24\.04/i.test(i.name) && i.status === 'active');
    if (!image) throw new ProviderError(`No Ubuntu 24.04 bare-metal image in ${s.offer.location}. Found: ${images.map((i) => i.name).join(', ').slice(0, 200)}`);
    const key = await this.call<{ id: string }>('add SSH key', 'POST', '/sshkey', { name: s.name, publicKey: s.publicKey });
    const r = await this.call<{ id: string }>('order server', 'POST', '/instance', { name: s.name, flavorId: s.offer.plan, imageId: image.id, region: s.offer.location, sshKeyId: key.id, monthlyBilling: false });
    return r.id;
  }

  async get(id: string): Promise<HostState> {
    const i = await this.call<Instance>('get server', 'GET', `/instance/${encodeURIComponent(id)}`);
    const ip = i.ipAddresses?.find((a) => a.type === 'public' && a.version === 4)?.ip ?? null;
    return { status: i.status === 'ACTIVE' && ip ? 'ready' : i.status === 'ERROR' ? 'failed' : 'pending', ip, user: i.image?.user ?? null, detail: i.status };
  }
  async destroy(ref: Pick<ResourceRef, 'id'>): Promise<void> {
    await gone('delete server', () => this.call('delete server', 'DELETE', `/instance/${encodeURIComponent(ref.id)}`));
  }
  async deleteKey(name: string): Promise<void> {
    const keys = await this.call<{ id: string; name: string }[]>('list SSH keys', 'GET', '/sshkey');
    for (const k of keys.filter((x) => x.name === name)) await gone('delete SSH key', () => this.call('delete SSH key', 'DELETE', `/sshkey/${encodeURIComponent(k.id)}`));
  }
  async listOwned(runId: string): Promise<ResourceRef[]> {
    const all = await this.call<Instance[]>('list servers', 'GET', '/instance');
    return all.filter((i) => i.status !== 'DELETED' && ownedBy(runId, i.name)).map((i) => ({ provider: this.id, kind: 'sandbox', id: i.id, name: i.name, runId }));
  }
}
