export type Status = 'ok' | 'failed' | 'timeout' | 'quota' | 'unsupported' | 'harness_error' | 'skipped';
export const STATUSES: readonly Status[] = ['ok', 'failed', 'timeout', 'quota', 'unsupported', 'harness_error', 'skipped'];

export type ProviderClass = 'fast_start' | 'persistent_computer' | 'other' | 'control';

/** `unknown` is a first-class answer: never turn it into `false`. */
export type Support = 'yes' | 'no' | 'unknown';

export interface Capabilities {
  pause: Support;
  /** Does the vendor document that RAM and processes survive a pause? */
  pausePreservesMemory: Support;
  snapshot: Support;
  fork: Support;
  exposePort: Support;
  customImage: Support;
  labels: Support;
}

export interface Size {
  vcpus: number;
  memGiB: number;
  diskGiB: number | null;
}

export interface SandboxSpec {
  runId: string;
  /** Unique, starts with `resourcePrefix(runId)`. The ledger is written with this name before create is called. */
  name: string;
  size: Size;
  /** null means the provider's stock image. */
  image: string | null;
  /** Provider-side auto-stop. The backstop if the harness dies. */
  ttlSeconds: number;
  /**
   * Call this as soon as the provider returns an ID, before waiting for readiness. The ID goes to the
   * ledger at once, so a failure while waiting cannot lose track of a paid sandbox.
   */
  onId?: (id: string) => void;
}

export interface SandboxHandle {
  provider: string;
  id: string;
  name: string;
  /** A writable absolute directory inside the sandbox. */
  workdir: string;
  /** The size the provider says we got, after rounding to what it sells. */
  documentedSize: Size;
  /** The image and region the provider says it used, if it says. */
  image?: string | null;
  region?: string | null;
  /** Adapter-private SDK object. */
  raw: unknown;
}

export interface Command {
  /** Run with a POSIX shell. */
  cmd: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface PauseRef {
  provider: string;
  id: string;
  name: string;
  handle: SandboxHandle;
}

export interface SnapshotRef {
  provider: string;
  id: string;
  name: string;
  runId: string;
}

export interface ResourceRef {
  provider: string;
  kind: 'sandbox' | 'snapshot';
  id: string;
  name: string;
  runId: string;
}

export interface SandboxProvider {
  id: string;
  sdkVersion: string;
  /** Environment variables the adapter reads. Their values are redacted everywhere. */
  envVars: readonly string[];
  /** What the adapter does about SDK retries. Shown in reports. */
  retryPolicy: string;
  capabilities(): Promise<Capabilities>;
  /** Maps a requested size to the closest size sold that is at least as large. */
  resolveSize(requested: Size): Size;
  /** Read-only auth check. Must not create anything. */
  checkAuth(): Promise<void>;
  create(spec: SandboxSpec): Promise<SandboxHandle>;
  exec(h: SandboxHandle, cmd: Command): Promise<ExecResult>;
  upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void>;
  download(h: SandboxHandle, path: string): Promise<Uint8Array>;
  pause?(h: SandboxHandle): Promise<PauseRef>;
  resume?(ref: PauseRef): Promise<SandboxHandle>;
  snapshot?(h: SandboxHandle, name: string): Promise<SnapshotRef>;
  restore?(ref: SnapshotRef, spec: SandboxSpec): Promise<SandboxHandle>;
  fork?(h: SandboxHandle, specs: SandboxSpec[]): Promise<SandboxHandle[]>;
  exposePort?(h: SandboxHandle, port: number): Promise<string>;
  /** Must succeed if the sandbox is already gone. */
  destroy(ref: Pick<ResourceRef, 'id' | 'name'>): Promise<void>;
  deleteSnapshot?(ref: Pick<ResourceRef, 'id' | 'name'>): Promise<void>;
  /**
   * Kinds this provider cannot list by our name or tag. The reaper then works from ledger IDs alone, and a
   * create that never answered cannot be found: only the provider's own auto-stop ends it.
   */
  unlistable?: ReadonlySet<ResourceRef['kind']>;
  /** Host to time a TCP connect against, for the network baseline. */
  apiHost?: string;
  /** Only resources that belong to `runId`. */
  listOwned(runId: string): Promise<ResourceRef[]>;
  close?(): Promise<void>;
}

/** Billable time, split by state. Raw input to the cost model. */
export interface UsageSegment {
  state: 'running' | 'paused' | 'stopped';
  ms: number;
}

export interface Usage {
  segments: UsageSegment[];
  size: Size;
  /** CPU time actually used, if it could be read from inside. null = unknown. */
  cpuActiveMs: number | null;
  creations: number;
  egressGiB: number | null;
}

export interface AttemptError {
  type: string;
  message: string;
  provider_code: string | null;
  http_status: number | null;
}

export interface BenchRecord {
  schema: 1;
  /** True for anything produced by the fake provider. Reports refuse to mix the two. */
  simulated: boolean;
  run_id: string;
  batch_id: string;
  attempt: number;
  attempt_key: string;
  provider: string;
  provider_class: ProviderClass;
  suite: string;
  case: string;
  status: Status;
  error: AttemptError | null;
  /** Reason this record's batch was voided, or null. Voided records stay in the raw data. */
  void: string | null;
  started_at: string;
  size: { requested: Size | null; documented: Size | null; measured: Record<string, unknown> | null };
  region: { provider: string | null; controller: string | null; rtt_ms: number | null };
  versions: { harness: string; sdk: string; image: string | null; trace: string | null };
  timings_ms: Record<string, number | null>;
  metrics: Record<string, unknown>;
  verification: Record<string, unknown>;
  usage: Usage | null;
  cost_usd: { estimated: number | null; basis: 'measured' | 'upper_bound' | null; billed: number | null; price_file: string | null };
}

/** Used in tags. Names use the short form because some providers cap them at 63 characters. */
export const PROJECT = 'yet-another-ai-sandbox-benchmark';
export const RESOURCE_PREFIX = 'yaasb';

/** Run IDs are lowercase alphanumeric so they fit every provider's naming rules. */
export function isRunId(s: string): boolean {
  return /^[a-z0-9]{10,20}$/.test(s);
}

export function resourcePrefix(runId: string): string {
  if (!isRunId(runId)) throw new Error(`Invalid run ID: ${JSON.stringify(runId)}`);
  return `${RESOURCE_PREFIX}-${runId}-`;
}

/** The only ownership test in the codebase. Adapters and the reaper both use it. */
export function ownedBy(runId: string, name: string | null | undefined): boolean {
  return typeof name === 'string' && name.startsWith(resourcePrefix(runId));
}
