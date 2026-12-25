import type { PriceBook } from '../core/cost.ts';
import type { StoredRecord } from '../core/records.ts';
import type { Manifest } from '../core/runner.ts';
import { ASSUMED_ACTIVE } from '../core/scenarios.ts';
import type { Size } from '../core/types.ts';
import type { HostFacts } from '../providers/firecracker/index.ts';
import { percentile } from '../stats/stats.ts';
import { best, compareTasks, hourly, levels, serverHourly, type HourlyRow, type Level, type Server, type TaskRow } from './cost.ts';

export interface ServerFile {
  server: Server;
  host: HostFacts;
  capacity: number;
  cpu_overcommit: number;
  size: Size;
  firecracker: string;
}

export interface MetalReport {
  run_id: string;
  mode: Manifest['mode'];
  warnings: string[];
  server: ServerFile;
  levels: Level[];
  best: Level[];
  tasks: TaskRow[];
  hourly: HourlyRow[];
  timings: { case: string; timing: string; n: number; p50: number | null; p95: number | null }[];
  statuses: Record<string, number>;
}

export const DISCLOSURE = '**Conflict of interest:** the author founded DEDICAT, which sells dedicated servers. This page compares renting a server with hosted sandboxes, so check the numbers yourself. Every input is shown and every number can be recomputed.';

export const NOT_INCLUDED = [
  'Your time to run, patch, secure and monitor the server, unless you set --ops-monthly',
  'A second server for failover. One server is a single point of failure; a hosted provider is not',
  'Data transfer, on either side',
  'Hosted plan fees, free credits and volume discounts',
  'Bursts above what fits on the server. A hosted provider can usually start more',
  'Isolation hardening. This runner does not use Firecracker\'s jailer, which its docs expect in production',
];

export function buildMetal(o: { manifest: Manifest; server: ServerFile; records: StoredRecord[]; hosted: StoredRecord[]; prices: PriceBook; sizes: ReadonlyMap<string, Size> }): MetalReport {
  const ls = levels(o.records, o.server.server);
  const traces = [...new Set(ls.map((l) => l.trace))];
  const tops = traces.map((t) => best(ls.filter((l) => l.trace === t))).filter((x): x is Level => x !== null);
  const alone = (t: string): StoredRecord[] => o.records.filter((x) => x.record.versions.trace === t && x.record.metrics['unit_size'] === 1);
  const warnings: string[] = [];
  if (o.server.host.virtualized) warnings.push('NOT BARE METAL. This machine is itself a virtual machine, so these numbers are for nested virtualization.');
  if (o.manifest.mode === 'fast') warnings.push('FAST MODE. Small samples. Good for checking that things work, not for publishing.');
  if (o.manifest.stopped) warnings.push(`The run stopped early: ${o.manifest.stopped}`);
  if (o.manifest.leftovers) warnings.push(`${o.manifest.leftovers} microVMs were left over. Run pnpm metal reap.`);
  const tasks = tops.flatMap((b) => compareTasks({ best: b, alone: alone(b.trace), server: o.server.server, hosted: o.hosted, prices: o.prices, sizes: o.sizes }));
  if (tasks.some((t) => t.basis === 'estimate')) warnings.push('ESTIMATES. Rows marked "estimate" use list prices and this server\'s task time. Nobody measured those providers, and time to install missing tools there is not counted. Pass --hosted <run_id> to use real runs.');

  const timings: MetalReport['timings'] = [];
  const main: Record<string, string[]> = { startup: ['create_ms', 'first_output_ms', 'warm_exec_ms'], pause_resume: ['pause_ms', 'resume_first_output_ms', 'memory_read_after_ms'] };
  for (const c of [...new Set(o.records.map((x) => `${x.record.suite}/${x.record.case}`))].sort()) {
    for (const t of main[c.split('/')[0] as string] ?? []) {
      const v = o.records.filter((x) => `${x.record.suite}/${x.record.case}` === c && x.record.status === 'ok' && x.record.void === null).map((x) => x.record.timings_ms[t]).filter((n): n is number => typeof n === 'number');
      if (v.length) timings.push({ case: c, timing: t, n: v.length, p50: percentile(v, 0.5), p95: percentile(v, 0.95) });
    }
  }
  const statuses: Record<string, number> = {};
  for (const x of o.records) statuses[x.record.status] = (statuses[x.record.status] ?? 0) + 1;
  return { run_id: o.manifest.run_id, mode: o.manifest.mode, warnings, server: o.server, levels: ls, best: tops, tasks, hourly: hourly(o.prices, o.sizes, o.server.server, o.server.capacity), timings, statuses };
}

const usd = (v: number | null): string => (v === null ? '' : v < 0.01 ? `$${v.toPrecision(3)}` : `$${v.toFixed(v < 1 ? 4 : 2)}`);
const pct = (v: number): string => (v > 1 ? 'never' : `${(100 * v).toFixed(v < 0.1 ? 1 : 0)}%`);
const ms = (v: number | null): string => (v === null ? '' : v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${v.toFixed(0)} ms`);
const big = (v: number): string => Math.ceil(v).toLocaleString('en-US');

export function hourlyMarkdown(rows: HourlyRow[], s: Server, capacity: number): string {
  return [
    `Your server: ${usd(s.monthlyUsd)} a month${s.opsMonthlyUsd ? ` plus ${usd(s.opsMonthlyUsd)} for running it` : ''}, or ${usd(serverHourly(s))} an hour. It fits ${capacity} sandboxes at once.`, '',
    `Break-even is the average number of sandboxes running around the clock at which the server costs the same. "Typical" assumes ${100 * ASSUMED_ACTIVE}% CPU use, which only matters where CPU is billed on active time.`, '',
    '| Provider | Size sold | Hosted per hour, typical | Hosted per hour, busy CPU | Break-even sandboxes | Share of server |', '|---|---|---:|---:|---:|---:|',
    ...rows.map((r) => `| ${r.provider} | ${r.size.vcpus} vCPU / ${r.size.memGiB} GiB | ${usd(r.hosted_usd_hour_typical)} | ${usd(r.hosted_usd_hour_busy)} | ${r.break_even_sandboxes.toFixed(1)} | ${r.break_even_share > 1 ? 'more than fits' : pct(r.break_even_share)} |`),
  ].join('\n');
}

export function metalMarkdown(r: MetalReport): string {
  const h = r.server.host;
  const L = [`# Self-hosted Firecracker report: ${r.run_id}`, '', DISCLOSURE, ''];
  for (const w of r.warnings) L.push(`> **${w}**`, '');
  L.push(`Host: ${h.cpu}, ${h.threads} threads, ${h.memGiB.toFixed(0)} GiB RAM, kernel ${h.kernel}. ${r.server.firecracker}. MicroVMs of ${r.server.size.vcpus} vCPU / ${r.server.size.memGiB} GiB.`, '');
  L.push(`Attempts by status: ${Object.entries(r.statuses).map(([k, v]) => `${k} ${v}`).join(', ')}.`, '');

  L.push('## Tasks per hour as the server fills up', '', 'Each task runs in its own fresh microVM. Cost per task assumes the server works at this rate all month, which is its best case.', '', '| Task | At once | Verified | Tasks per hour | Task time p50 | p95 | Cost per task, server always busy |', '|---|---:|---:|---:|---:|---:|---:|');
  for (const l of r.levels) L.push(`| ${l.trace} | ${l.density} | ${l.ok}/${l.attempts} | ${l.tasks_per_hour.toFixed(1)} | ${ms(l.work_ms_p50)} | ${ms(l.work_ms_p95)} | ${usd(l.usd_per_task_full)} |`);
  L.push('');

  for (const b of r.best) {
    L.push(`## Cost per completed task: ${b.trace}`, '', `Best reliable level: ${b.density} at once, ${b.tasks_per_hour.toFixed(1)} tasks per hour.`, '', '| Server busy | Cost per task |', '|---:|---:|');
    for (const u of [1, 0.75, 0.5, 0.25, 0.1, 0.05]) L.push(`| ${100 * u}% | ${usd((b.usd_per_task_full as number) / u)} |`);
    L.push('', '| Provider | Hosted cost per task | Basis | Server wins above | Tasks per month at break-even |', '|---|---:|---|---:|---:|');
    for (const t of r.tasks.filter((x) => x.trace === b.trace)) L.push(`| ${t.provider} | ${usd(t.usd_per_task)} | ${t.basis} | ${t.break_even_utilization > 1 ? 'never' : `${pct(t.break_even_utilization)} busy`} | ${t.break_even_utilization > 1 ? `${big(t.break_even_tasks_month)}, more than it can do` : big(t.break_even_tasks_month)} |`);
    L.push('');
  }
  if (!r.best.length) L.push('No level reached 95% verified tasks, so there is no cost comparison.', '');

  L.push('## Cost per running hour', '', hourlyMarkdown(r.hourly, r.server.server, r.server.capacity), '');
  L.push('## Startup and resume', '', 'The harness ran on the same machine, so there is no network delay in these times. Do not put them next to hosted times, which include it.', '', '| Case | Timing | n | p50 | p95 |', '|---|---|---:|---:|---:|', ...r.timings.map((t) => `| ${t.case} | ${t.timing} | ${t.n} | ${ms(t.p50)} | ${ms(t.p95)} |`), '');
  L.push('## Not included', '', ...NOT_INCLUDED.map((n) => `- ${n}`), '');
  return L.join('\n');
}
