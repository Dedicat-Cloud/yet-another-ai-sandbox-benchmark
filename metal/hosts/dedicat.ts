import { UnsupportedError } from '../../core/errors.ts';
import type { ResourceRef } from '../../core/types.ts';
import type { HostProvider, HostState, Offer } from './types.ts';

/**
 * Stub. DEDICAT has no public API yet, so this makes no network calls and orders nothing.
 *
 * To finish it: set `stub` to false, list the environment variables, and fill in the methods the way
 * latitude.ts does. Until then, run `pnpm metal run` by hand on a DEDICAT server.
 */
export class Dedicat implements HostProvider {
  readonly id = 'dedicat';
  readonly name = 'DEDICAT';
  readonly stub = true;
  readonly billing = 'Not available by API yet';
  readonly envVars = [] as const;
  readonly sources = [] as const;
  private no(): never {
    throw new UnsupportedError('DEDICAT has no public API yet');
  }
  async offers(): Promise<Offer[]> {
    return [];
  }
  async order(): Promise<string> {
    return this.no();
  }
  async get(): Promise<HostState> {
    return this.no();
  }
  async destroy(): Promise<void> {
    this.no();
  }
  async deleteKey(): Promise<void> {}
  async listOwned(): Promise<ResourceRef[]> {
    return [];
  }
}
