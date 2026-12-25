import type { Ledger } from './ledger.ts';
import { ownedBy } from './types.ts';
import type { ResourceRef, SandboxProvider } from './types.ts';

export interface ReapResult {
  found: ResourceRef[];
  destroyed: ResourceRef[];
  errors: { provider: string; runId: string; message: string }[];
  /** Ledger entries for providers we could not check, for example because a key is missing. */
  unchecked: { provider: string; runId: string }[];
  /** Creates that never answered, at providers that cannot list by name. Only their auto-stop will end these. */
  unverifiable: { provider: string; name: string }[];
}

/** The part of a provider that cleanup needs. Server providers have it too. */
export type Reapable = Pick<SandboxProvider, 'destroy' | 'deleteSnapshot' | 'listOwned' | 'unlistable'>;

/** A create that never returned may still appear later. Keep checking for it this long. */
const INTENT_GRACE_MS = 15 * 60_000;

/**
 * Deletes leftovers of our own runs and nothing else. A resource must pass three tests: its run ID is in
 * our ledger, the adapter returned it for that run, and its name has that run's prefix.
 */
export async function reap(ledger: Ledger, providers: ReadonlyMap<string, Reapable>, opts: { dryRun: boolean; runId?: string; log: (m: string) => void }): Promise<ReapResult> {
  const out: ReapResult = { found: [], destroyed: [], errors: [], unchecked: [], unverifiable: [] };
  const targets = new Map<string, { provider: string; runId: string }>();
  for (const e of ledger.open(opts.runId)) targets.set(`${e.provider}/${e.runId}`, { provider: e.provider, runId: e.runId });

  for (const { provider, runId } of targets.values()) {
    const p = providers.get(provider);
    if (!p) {
      out.unchecked.push({ provider, runId });
      continue;
    }
    try {
      const listed = await p.listOwned(runId);
      const mine = listed.filter((r) => r.provider === provider && r.runId === runId && ownedBy(runId, r.name));
      for (const r of listed) if (!mine.includes(r)) opts.log(`${provider}: ignoring ${r.id}; it is not ours`);
      // Where the provider cannot list, the IDs in our own ledger are the proof of ownership.
      for (const e of ledger.open(runId)) {
        if (e.provider !== provider || !p.unlistable?.has(e.kind)) continue;
        if (e.id) mine.push({ provider, kind: e.kind, id: e.id, name: e.name, runId });
        else out.unverifiable.push({ provider, name: e.name });
      }
      out.found.push(...mine);
      if (opts.dryRun) continue;
      let failed = false;
      // Sandboxes first: some providers refuse to delete a snapshot that is in use.
      for (const r of mine.sort((a, b) => a.kind.localeCompare(b.kind))) {
        try {
          if (r.kind === 'sandbox') await p.destroy(r);
          else if (p.deleteSnapshot) await p.deleteSnapshot(r);
          else throw new Error('adapter cannot delete snapshots');
          out.destroyed.push(r);
        } catch (e) {
          failed = true;
          out.errors.push({ provider, runId, message: `${r.kind} ${r.id}: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      if (failed) continue;
      // The provider lists nothing of ours any more, so open entries are settled, except recent creates that never answered.
      for (const e of ledger.open(runId)) {
        if (e.provider !== provider) continue;
        const seen = mine.some((r) => r.name === e.name);
        if (e.state === 'intent' && !seen && Date.now() - e.at < INTENT_GRACE_MS) continue;
        ledger.write('destroyed', { runId, provider, kind: e.kind, name: e.name, id: e.id });
      }
    } catch (e) {
      out.errors.push({ provider, runId, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** Asks each provider directly, ignoring the ledger. */
export async function findLeftovers(providers: Iterable<SandboxProvider>, runId: string): Promise<ResourceRef[]> {
  const out: ResourceRef[] = [];
  for (const p of providers) out.push(...(await p.listOwned(runId)).filter((r) => ownedBy(runId, r.name)));
  return out;
}
