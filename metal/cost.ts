import { costOf, type Price, type PriceBook } from '../core/cost.ts';
import type { StoredRecord } from '../core/records.ts';
import { ASSUMED_ACTIVE } from '../core/scenarios.ts';
import type { Size } from '../core/types.ts';
import { percentile, wilson } from '../stats/stats.ts';

export const HOURS_PER_MONTH = 730;

export interface Server {
  /** What the server costs each month, whether or not it is used. */
  monthlyUsd: number;
  /** Your time, spares and monitoring. Hosted prices include theirs. */
  opsMonthlyUsd: number;
  memGiB: number;
  threads: number;
}
export const serverHourly = (s: Server): number => (s.monthlyUsd + s.opsMonthlyUsd) / HOURS_PER_MONTH;

/** One sandbox's share of a full server. Used for the raw records; the report uses the whole server's cost. */
export function serverPrice(s: Server, size: Size, capacity: number): Price {
  return {
    model: 'bundle', bundles: [{ vcpus: size.vcpus, mem_gib: size.memGiB, disk_gib: size.diskGiB ?? 0, usd_hour: serverHourly(s) / Math.max(1, capacity) }],
    cpu_basis: 'allocated', increment_s: 0.001, minimum_s: 0, per_creation_usd: 0, paused: { compute: false, disk: false }, disk_included_gib: 0, snapshot_gib_month: 0, egress_gib: 0,
    plan: { name: 'your server', usd_month: s.monthlyUsd }, unverified: [], sources: ['--server-monthly'],
  };
}

export interface HourlyRow {
  provider: string;
  /** What that provider sells for the size asked. */
  size: Size;
  hosted_usd_hour_busy: number;
  /** At 20% CPU use. Lower only where CPU is billed on active time. */
  hosted_usd_hour_typical: number;
  /** Average number of running sandboxes, around the clock, at which the server costs the same. */
  break_even_sandboxes: number;
  /** Break-even as a share of what fits on the server. Above 1, the server never wins. */
  break_even_share: number;
}

/** Needs no benchmark run: list prices against the price of a server. */
export function hourly(prices: PriceBook, sizes: ReadonlyMap<string, Size>, s: Server, capacity: number): HourlyRow[] {
  const at = (p: Price, size: Size, active: number): number =>
    costOf(p, { segments: [{ state: 'running', ms: 3_600_000 }], size, cpuActiveMs: 3_600_000 * size.vcpus * active, creations: 1, egressGiB: 0 }).usd;
  return [...sizes].map(([provider, size]) => {
    const p = prices.providers[provider] as Price;
    const typical = at(p, size, ASSUMED_ACTIVE);
    const be = serverHourly(s) / typical;
    return { provider, size, hosted_usd_hour_busy: at(p, size, 1), hosted_usd_hour_typical: typical, break_even_sandboxes: be, break_even_share: capacity > 0 ? be / capacity : Infinity };
  }).sort((a, b) => b.hosted_usd_hour_typical - a.hosted_usd_hour_typical);
}

export interface Level {
  trace: string;
  /** Tasks started at once, each in its own microVM. */
  density: number;
  units: number;
  attempts: number;
  ok: number;
  success_rate: number;
  success_ci95: [number, number] | null;
  /** Verified tasks per hour, from the first create to the last destroy. */
  tasks_per_hour: number;
  work_ms_p50: number | null;
  work_ms_p95: number | null;
  /** Server cost over verified tasks when it runs at this rate all month. */
  usd_per_task_full: number | null;
}

/** Voided and harness-error units stay out, because their wall time says nothing about the server. */
export function levels(records: StoredRecord[], s: Server): Level[] {
  const groups = new Map<string, StoredRecord[]>();
  for (const x of records) {
    const r = x.record;
    if (r.suite !== 'agent_task' || r.void !== null || !r.versions.trace) continue;
    const k = `${r.versions.trace}|${Number(r.metrics['unit_size'])}`;
    groups.set(k, [...(groups.get(k) ?? []), x]);
  }
  const out: Level[] = [];
  for (const [k, xs] of groups) {
    const [trace, n] = k.split('|') as [string, string];
    const units = new Map<string, StoredRecord[]>();
    for (const x of xs) {
      const u = `${x.record.case}/${x.record.batch_id}/${Math.floor((x.record.attempt - 1) / Number(n))}`;
      units.set(u, [...(units.get(u) ?? []), x]);
    }
    const clean = [...units.values()].filter((u) => u.every((x) => ['ok', 'failed', 'timeout'].includes(x.record.status)));
    if (!clean.length) continue;
    const rows = clean.flat().map((x) => x.record);
    const wallH = clean.reduce((a, u) => a + Number(u[0]?.record.metrics['unit_wall_ms']), 0) / 3_600_000;
    const ok = rows.filter((r) => r.status === 'ok');
    const work = ok.map((r) => r.timings_ms['work_ms']).filter((v): v is number => typeof v === 'number');
    const rate = ok.length / wallH;
    out.push({
      trace, density: Number(n), units: clean.length, attempts: rows.length, ok: ok.length, success_rate: ok.length / rows.length, success_ci95: wilson(ok.length, rows.length),
      tasks_per_hour: rate, work_ms_p50: percentile(work, 0.5), work_ms_p95: percentile(work, 0.95), usd_per_task_full: ok.length ? serverHourly(s) / rate : null,
    });
  }
  return out.sort((a, b) => a.trace.localeCompare(b.trace) || a.density - b.density);
}

export const MIN_SUCCESS = 0.95;

/** The densest useful level: most verified tasks per hour among levels that stay reliable. */
export function best(ls: Level[]): Level | null {
  return ls.filter((l) => l.success_rate >= MIN_SUCCESS).sort((a, b) => b.tasks_per_hour - a.tasks_per_hour)[0] ?? null;
}

export interface TaskRow {
  provider: string;
  trace: string;
  usd_per_task: number;
  basis: 'measured' | 'estimate';
  /** Share of the month the server must be busy to match this provider. Above 1, the server never wins. */
  break_even_utilization: number;
  break_even_tasks_month: number;
}

/**
 * Compares the best level with hosted providers. `measured` uses real hosted runs of the same trace.
 * `estimate` applies a provider's list price to the time one task took alone on this server.
 */
export function compareTasks(o: { best: Level; alone: StoredRecord[]; server: Server; hosted: StoredRecord[]; prices: PriceBook; sizes: ReadonlyMap<string, Size> }): TaskRow[] {
  const monthly = o.server.monthlyUsd + o.server.opsMonthlyUsd;
  const max = o.best.tasks_per_hour * HOURS_PER_MONTH;
  const rows: TaskRow[] = [];
  const add = (provider: string, usd: number, basis: TaskRow['basis']): void => {
    const be = monthly / usd;
    rows.push({ provider, trace: o.best.trace, usd_per_task: usd, basis, break_even_tasks_month: be, break_even_utilization: be / max });
  };
  const running = o.alone.filter((x) => x.record.status === 'ok' && x.record.usage).map((x) => (x.record.usage?.segments ?? []).filter((g) => g.state === 'running').reduce((a, g) => a + g.ms, 0));
  const typicalMs = percentile(running, 0.5);
  const cpu = percentile(o.alone.map((x) => x.record.usage?.cpuActiveMs).filter((v): v is number => typeof v === 'number'), 0.5);
  for (const [id, size] of o.sizes) {
    const mine = o.hosted.map((x) => x.record).filter((r) => !r.simulated && r.provider === id && r.versions.trace === o.best.trace && r.void === null && ['ok', 'failed', 'timeout'].includes(r.status));
    const ok = mine.filter((r) => r.status === 'ok').length;
    if (ok > 0 && mine.every((r) => r.cost_usd.estimated !== null)) add(id, mine.reduce((a, r) => a + (r.cost_usd.estimated as number), 0) / ok, 'measured');
    else if (typicalMs !== null) add(id, costOf(o.prices.providers[id] as Price, { segments: [{ state: 'running', ms: typicalMs }], size, cpuActiveMs: cpu, creations: 1, egressGiB: 0 }).usd, 'estimate');
  }
  return rows.sort((a, b) => a.usd_per_task - b.usd_per_task);
}
