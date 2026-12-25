import { join } from 'node:path';
import type { SandboxProvider } from '../core/types.ts';

/** Adapters load their SDK only when used, so one broken SDK cannot stop the others. */
const FACTORIES: Record<string, () => Promise<SandboxProvider>> = {};

export const ADAPTER_IDS: readonly string[] = Object.keys(FACTORIES);

export async function loadProvider(id: string, cacheDir: string): Promise<SandboxProvider> {
  if (id === 'fake') return new (await import('./fake/index.ts')).FakeProvider({ stateDir: join(cacheDir, 'fake') });
  const f = FACTORIES[id];
  if (!f) throw new Error(`No adapter for ${JSON.stringify(id)}. Available: fake, ${ADAPTER_IDS.join(', ')}`);
  return f();
}
