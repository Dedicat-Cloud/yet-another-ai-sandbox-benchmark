import { randomUUID } from 'node:crypto';
import { BudgetError } from './errors.ts';
import { appendJsonl, readJsonl } from './jsonl.ts';

export interface Caps {
  runUsd: number;
  providerUsd: number;
  dayUsd: number;
}

interface SpendRow {
  day: string;
  simulated: boolean;
  run_id: string;
  provider: string;
  reservation: string;
  /** Worst case while open, then the settled amount. */
  usd: number;
  settled: boolean;
}

/**
 * Reserves the worst case before each create. `reserve` is synchronous and Node runs one callback at a
 * time, so concurrent attempts cannot both take the last dollar. Rows are durable: a killed run keeps its
 * full reservation against the day cap, because we do not know what it really cost.
 */
export class Budget {
  private readonly path: string;
  private readonly caps: Caps;
  private readonly runId: string;
  private readonly simulated: boolean;
  private readonly rows = new Map<string, SpendRow>();

  constructor(path: string, caps: Caps, runId: string, simulated: boolean) {
    for (const [k, v] of Object.entries(caps)) if (!(Number.isFinite(v) && v >= 0)) throw new Error(`Budget cap ${k} must be a number >= 0`);
    this.path = path;
    this.caps = caps;
    this.runId = runId;
    this.simulated = simulated;
    for (const { row } of readJsonl<SpendRow>(path)) this.rows.set(row.reservation, row);
  }

  private sum(f: (r: SpendRow) => boolean): number {
    let t = 0;
    for (const r of this.rows.values()) if (r.simulated === this.simulated && f(r)) t += r.usd;
    return t;
  }

  runTotal(): number {
    return this.sum((r) => r.run_id === this.runId);
  }
  providerTotal(p: string): number {
    return this.sum((r) => r.run_id === this.runId && r.provider === p);
  }
  dayTotal(day = today()): number {
    return this.sum((r) => r.day === day);
  }

  reserve(provider: string, worstCaseUsd: number): string {
    if (!(Number.isFinite(worstCaseUsd) && worstCaseUsd >= 0)) throw new BudgetError(`No worst-case cost for ${provider}; refusing to create a sandbox`);
    const eps = 1e-9;
    const checks: [string, number, number][] = [
      ['run', this.runTotal(), this.caps.runUsd],
      ['provider', this.providerTotal(provider), this.caps.providerUsd],
      ['day', this.dayTotal(), this.caps.dayUsd],
    ];
    for (const [name, used, cap] of checks) {
      if (used + worstCaseUsd > cap + eps) {
        throw new BudgetError(`${name} cap $${cap} would be exceeded: $${used.toFixed(4)} used or reserved, $${worstCaseUsd.toFixed(4)} needed for ${provider}`);
      }
    }
    const row: SpendRow = { day: today(), simulated: this.simulated, run_id: this.runId, provider, reservation: randomUUID(), usd: worstCaseUsd, settled: false };
    this.put(row);
    return row.reservation;
  }

  /** null keeps the full reservation: unknown cost is treated as the worst case, never as zero. */
  settle(reservation: string, actualUsd: number | null): void {
    const r = this.rows.get(reservation);
    if (!r) throw new Error('Unknown reservation');
    this.put({ ...r, usd: actualUsd ?? r.usd, settled: true });
  }

  private put(r: SpendRow): void {
    appendJsonl(this.path, [r]);
    this.rows.set(r.reservation, r);
  }
}

const today = (): string => new Date().toISOString().slice(0, 10);
