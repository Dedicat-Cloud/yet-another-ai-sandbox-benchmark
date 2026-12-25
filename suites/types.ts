import type { SandboxOptions, Session } from '../core/session.ts';
import type { Capabilities, SandboxProvider, SnapshotRef } from '../core/types.ts';

export interface CaseConfig {
  id: string;
  /** Blocks of time. Confidence intervals resample these, so use many batches rather than many attempts per batch. */
  batches: number;
  /** Attempts per provider in each batch. */
  per_batch: number;
  /** Sandboxes started at once. Each one is its own record. */
  burst: number;
  options: Record<string, unknown>;
}

/** What a suite fills in. The runner adds identity, status, usage and cost. */
export interface Draft {
  timings: Record<string, number | null>;
  metrics: Record<string, unknown>;
  verification: Record<string, unknown>;
  trace: string | null;
}

export interface AttemptContext {
  provider: SandboxProvider;
  caps: Capabilities;
  case: CaseConfig;
  simulated: boolean;
  draft: Draft;
  cacheDir: string;
  log: (m: string) => void;
  /** Opens a sandbox. The runner always closes it. */
  open(opts: Partial<SandboxOptions> & { ttlSeconds: number }, from?: SnapshotRef): Promise<Session>;
}

export interface Suite {
  id: string;
  describe: string;
  /** Sandbox time for one attempt: `max` sets the auto-stop and the budget reservation, `typical` sets the estimate. */
  seconds(c: CaseConfig): { typical: number; max: number };
  /**
   * Throw a BenchError to end with its status. Returning means verified success.
   * Any other exception is recorded as `harness_error`.
   */
  run(ctx: AttemptContext): Promise<void>;
}

export function numberOption(c: CaseConfig, key: string, fallback: number): number {
  const v = c.options[key];
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`Case ${c.id}: ${key} must be a number >= 0`);
  return v;
}
