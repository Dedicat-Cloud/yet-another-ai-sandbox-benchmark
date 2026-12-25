import { appendJsonl, readJsonl } from './jsonl.ts';

type LedgerEvent = 'intent' | 'created' | 'create_failed' | 'destroyed';

interface LedgerRow {
  at: string;
  event: LedgerEvent;
  run_id: string;
  provider: string;
  kind: 'sandbox' | 'snapshot';
  name: string;
  id: string | null;
}

export interface LedgerEntry {
  runId: string;
  provider: string;
  kind: 'sandbox' | 'snapshot';
  name: string;
  id: string | null;
  state: LedgerEvent;
  /** When the entry last changed, in ms since the epoch. */
  at: number;
}

/**
 * Write-ahead log of every paid resource. `intent` is on disk before the create call, so a create that
 * times out, or a killed process, always leaves a trace for the reaper.
 */
export class Ledger {
  private readonly path: string;
  private readonly entries = new Map<string, LedgerEntry>();

  constructor(path: string) {
    this.path = path;
    for (const { row } of readJsonl<LedgerRow>(path)) this.apply(row);
  }

  private apply(r: LedgerRow): void {
    const key = `${r.provider}/${r.kind}/${r.name}`;
    const prev = this.entries.get(key);
    this.entries.set(key, { runId: r.run_id, provider: r.provider, kind: r.kind, name: r.name, id: r.id ?? prev?.id ?? null, state: r.event, at: Date.parse(r.at) });
  }

  write(event: LedgerEvent, r: { runId: string; provider: string; kind: 'sandbox' | 'snapshot'; name: string; id?: string | null }): void {
    const row: LedgerRow = { at: new Date().toISOString(), event, run_id: r.runId, provider: r.provider, kind: r.kind, name: r.name, id: r.id ?? null };
    appendJsonl(this.path, [row]);
    this.apply(row);
  }

  /** Everything that may still exist at a provider. */
  open(runId?: string): LedgerEntry[] {
    return [...this.entries.values()].filter((e) => (e.state === 'intent' || e.state === 'created') && (!runId || e.runId === runId));
  }

  knowsRun(runId: string): boolean {
    return [...this.entries.values()].some((e) => e.runId === runId);
  }
}
