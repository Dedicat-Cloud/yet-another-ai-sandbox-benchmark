import { join } from 'node:path';
import type { SandboxProvider } from '../core/types.ts';
import type { Upstream } from './computesdk/index.ts';

/** Listed here, not imported, so that ComputeSDK's own SDK still loads only when used. */
const VIA_COMPUTESDK: readonly Upstream[] = ['archil', 'beam', 'boat', 'daytona', 'e2b', 'freestyle', 'groundbox', 'microsandbox', 'modal', 'superserve', 'vercel'];

/** Adapters load their SDK only when used, so one broken SDK cannot stop the others. */
const FACTORIES: Record<string, () => Promise<SandboxProvider>> = {
  e2b: async () => new (await import('./e2b/index.ts')).E2BProvider(),
  daytona: async () => new (await import('./daytona/index.ts')).DaytonaProvider(),
  boat: async () => new (await import('./boat/index.ts')).BoatProvider(),
  modal: async () => new (await import('./modal/index.ts')).ModalProvider(),
  vercel: async () => new (await import('./vercel/index.ts')).VercelProvider(),
  cloudflare: async () => new (await import('./cloudflare/index.ts')).CloudflareProvider(),
  instabox: async () => new (await import('./instabox/index.ts')).InstaBoxProvider(),
  superserve: async () => new (await import('./superserve/index.ts')).SuperserveProvider(),
  freestyle: async () => new (await import('./freestyle/index.ts')).FreestyleProvider(),
  isorun: async () => new (await import('./isorun/index.ts')).IsorunProvider(),
  ...Object.fromEntries(VIA_COMPUTESDK.map((u) => [`computesdk-${u}`, async () => new (await import('./computesdk/index.ts')).ComputeSDKProvider(u)])),
};

export const ADAPTER_IDS: readonly string[] = Object.keys(FACTORIES);

export async function loadProvider(id: string, cacheDir: string): Promise<SandboxProvider> {
  if (id === 'fake') return new (await import('./fake/index.ts')).FakeProvider({ stateDir: join(cacheDir, 'fake') });
  const f = FACTORIES[id];
  if (!f) throw new Error(`No adapter for ${JSON.stringify(id)}. Available: fake, ${ADAPTER_IDS.join(', ')}`);
  return f();
}
