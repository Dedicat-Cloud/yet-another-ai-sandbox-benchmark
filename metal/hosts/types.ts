import type { ResourceRef } from '../../core/types.ts';

export interface Offer {
  /** What to order. */
  plan: string;
  location: string;
  cpu: string;
  threads: number | null;
  memGiB: number;
  currency: 'USD' | 'EUR';
  hourly: number;
  setupFee: number;
  /** Where the price came from. */
  priceSource: 'api' | 'price list';
}

export interface HostState {
  status: 'pending' | 'ready' | 'failed';
  ip: string | null;
  /** SSH user, if the API says. */
  user: string | null;
  detail: string;
}

export interface OrderSpec {
  /** Also the name of the SSH key at the provider. */
  name: string;
  offer: Offer;
  publicKey: string;
}

/** A company that rents whole servers by API. All calls are sent once; nothing here retries. */
export interface HostProvider {
  id: string;
  name: string;
  /** True while there is no API to call. */
  stub: boolean;
  billing: string;
  envVars: readonly string[];
  sources: readonly string[];
  /** Read-only. */
  offers(): Promise<Offer[]>;
  /** Costs money. Returns the ID that `get` and `destroy` take. */
  order(spec: OrderSpec): Promise<string>;
  /** Asks the provider to check the order without placing it. Only where the API has such a mode. */
  dryRun?(spec: OrderSpec): Promise<string>;
  get(id: string): Promise<HostState>;
  /** Ends billing. Must succeed if the server is already gone. */
  destroy(ref: Pick<ResourceRef, 'id' | 'name'>): Promise<void>;
  /** Removes our SSH key. Must succeed if it is already gone. */
  deleteKey(name: string): Promise<void>;
  listOwned(runId: string): Promise<ResourceRef[]>;
}
