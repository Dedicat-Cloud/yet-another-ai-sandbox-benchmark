import type { PriceBook } from '../core/cost.ts';
import { MAX_PRICE_AGE_DAYS, priceAgeDays } from '../core/cost.ts';
import { loadRecords, type StoredRecord } from '../core/records.ts';
import { rawPath, readManifest, type Manifest } from '../core/runner.ts';
import { ASSUMED_ACTIVE, scenarios, type Scenarios } from '../core/scenarios.ts';
import { STATUSES, type BenchRecord, type Capabilities, type Size, type Status } from '../core/types.ts';
import { bootstrapCi, compareMedians, MIN_BATCHES, summarize, wilson, type Comparison, type Sample, type Summary } from '../stats/stats.ts';

export const SIMULATED_BANNER = 'SIMULATED. These numbers come from a fake provider and describe no real product.';
export const RELIABILITY_THRESHOLD = 0.95;

export interface CaseReport {
  provider: string;
  provider_class: string;
  suite: string;
  case: string;
  counts: Record<Status, number>;
  voided: number;
  /** Verified successes over attempts that were the provider's to win or lose. */
  success_rate: number | null;
  success_ci95: [number, number] | null;
  below_reliability_threshold: boolean;
  timings: Record<string, Summary>;
  /** Share of attempts where each outside check passed. null values are left out, not counted as failures. */
  checks: Record<string, { passed: number; checked: number }>;
  total_cost_usd: number | null;
  /** All attempts' cost over verified successes. `not completed` when nothing succeeded. */
  cost_per_success_usd: number | 'not completed' | null;
  cost_ci95: [number, number] | null;
  cost_basis: 'measured' | 'upper_bound' | null;
  cost_gaps: string[];
  suspected_sdk_retries: number;
  size: { requested: Size | null; documented: Size | null; measured: Record<string, unknown> | null };
}

/** One kind of machine a provider placed us on, as seen from inside. */
export interface Machine {
  provider: string;
  cpu: string;
  cpu_id: string;
  cpus: number | null;
  mem_gib: number | null;
  disk_gib: number | null;
  fs: string;
  image: string;
  os: string;
  region: string;
  near: string;
  attempts: number;
}

export interface Report {
  simulated: boolean;
  mode: 'fast' | 'normal';
  run_id: string;
  generated_from: string;
  harness: string;
  started_at: string | null;
  ended_at: string | null;
  stopped: string | null;
  leftovers: number | null;
  price_file: string;
  price_age_days: number;
  warnings: string[];
  cases: CaseReport[];
  machines: Machine[];
  scenarios: Record<string, Scenarios>;
}

const COUNTED: readonly Status[] = ['ok', 'failed', 'timeout'];
const sampleOf = (r: BenchRecord, v: number): Sample => ({ batch: r.batch_id, value: v });

export interface MetricRef {
  provider: string;
  suite: string;
  case: string;
  metric: string;
}

/** Metric IDs look like `e2b/startup/single_stock/first_output_ms`. */
export function parseMetric(id: string): MetricRef {
  const [provider, suite, c, metric, ...rest] = id.split('/');
  if (!provider || !suite || !c || !metric || rest.length) throw new Error('A metric looks like provider/suite/case/timing, for example fake/startup/single_stock/first_output_ms');
  return { provider, suite, case: c, metric };
}

/** The records behind one published timing. Reports and `explain` share this, so they cannot disagree. */
export function selectTiming(all: StoredRecord[], m: MetricRef): StoredRecord[] {
  return all.filter(({ record: r }) => r.provider === m.provider && r.suite === m.suite && r.case === m.case && r.status === 'ok' && r.void === null && typeof r.timings_ms[m.metric] === 'number');
}

function costPerSuccess(rs: BenchRecord[]): number | null {
  const ok = rs.filter((r) => r.status === 'ok').length;
  return ok === 0 ? null : rs.reduce((a, r) => a + (r.cost_usd.estimated ?? 0), 0) / ok;
}

function costCi(rs: BenchRecord[], seed: string): [number, number] | null {
  // Resample whole batches of attempts, then recompute the ratio each time.
  const idx = rs.map((r, i) => sampleOf(r, i));
  return bootstrapCi(idx, (is) => costPerSuccess(is.map((i) => rs[i] as BenchRecord)), seed);
}

export function buildReport(o: { resultsDir: string; runId: string; prices: PriceBook; allowStalePrices: boolean; caps: Record<string, Capabilities> }): Report {
  const m: Manifest = readManifest(o.resultsDir, o.runId);
  const path = rawPath(o.resultsDir, o.runId);
  const stored = loadRecords(path);
  if (stored.length === 0) throw new Error(`Run ${o.runId} has no records`);
  if (new Set(stored.map((s) => s.record.simulated)).size > 1) throw new Error('This run mixes simulated and real records. Refusing to report it');
  const simulated = (stored[0] as StoredRecord).record.simulated;
  const age = priceAgeDays(o.prices);
  const warnings: string[] = [];
  if (simulated) warnings.push(SIMULATED_BANNER);
  if (m.mode === 'fast') warnings.push('FAST MODE. Waits and sample sizes are cut to fit about 15 minutes. Good for checking that things work. Do not publish it or compare it with a full run.');
  if (age > MAX_PRICE_AGE_DAYS) {
    if (!o.allowStalePrices) throw new Error(`${o.prices.file} is ${age} days old; the limit is ${MAX_PRICE_AGE_DAYS}. Recheck the prices, or pass --allow-stale-prices`);
    warnings.push(`STALE PRICES. ${o.prices.file} is ${age} days old.`);
  }
  if (m.stopped) warnings.push(`The run stopped early: ${m.stopped}`);
  if (m.leftovers) warnings.push(`${m.leftovers} resources were still at a provider when the run ended. Run bench reap.`);

  const groups = new Map<string, StoredRecord[]>();
  for (const s of stored) {
    const k = `${s.record.provider}/${s.record.suite}/${s.record.case}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  const cases = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]): CaseReport => {
    const all = rows.map((r) => r.record);
    const first = all[0] as BenchRecord;
    const valid = all.filter((r) => r.void === null);
    const counts = Object.fromEntries(STATUSES.map((s) => [s, all.filter((r) => r.status === s).length])) as Record<Status, number>;
    const tried = valid.filter((r) => COUNTED.includes(r.status));
    const ok = tried.filter((r) => r.status === 'ok').length;
    const timings: Record<string, Summary> = {};
    for (const name of [...new Set(valid.flatMap((r) => Object.keys(r.timings_ms)))].sort()) {
      const xs = selectTiming(rows, { provider: first.provider, suite: first.suite, case: first.case, metric: name }).map(({ record: r }) => sampleOf(r, r.timings_ms[name] as number));
      if (xs.length) timings[name] = summarize(xs, `${o.runId}/${key}/${name}`);
    }
    const checks: CaseReport['checks'] = {};
    for (const r of tried) {
      for (const [k, v] of Object.entries(r.verification)) {
        if (typeof v !== 'boolean') continue;
        const c = (checks[k] ??= { passed: 0, checked: 0 });
        c.checked++;
        if (v) c.passed++;
      }
    }
    const priced = tried.length > 0 && tried.every((r) => r.cost_usd.estimated !== null);
    return {
      provider: first.provider, provider_class: first.provider_class, suite: first.suite, case: first.case, counts, voided: all.length - valid.length,
      success_rate: tried.length ? ok / tried.length : null, success_ci95: wilson(ok, tried.length),
      below_reliability_threshold: tried.length > 0 && ok / tried.length < RELIABILITY_THRESHOLD,
      timings, checks,
      total_cost_usd: priced ? tried.reduce((a, r) => a + (r.cost_usd.estimated as number), 0) : null,
      cost_per_success_usd: !priced ? null : ok === 0 ? 'not completed' : costPerSuccess(tried),
      cost_ci95: priced && ok > 0 ? costCi(tried, `${o.runId}/${key}/cost`) : null,
      cost_basis: priced ? (tried.some((r) => r.cost_usd.basis === 'upper_bound') ? 'upper_bound' : 'measured') : null,
      cost_gaps: [...new Set(tried.flatMap((r) => (r.metrics['cost_gaps'] as string[] | undefined) ?? []))],
      suspected_sdk_retries: tried.reduce((a, r) => a + Number(r.metrics['suspected_sdk_retries'] ?? 0), 0),
      size: { requested: first.size.requested, documented: all.find((r) => r.size.documented)?.size.documented ?? null, measured: all.find((r) => r.size.measured)?.size.measured ?? null },
    };
  });

  const sc: Report['scenarios'] = {};
  for (const id of m.providers) {
    const p = o.prices.providers[id];
    const size = cases.find((c) => c.provider === id && c.size.documented)?.size.documented;
    const caps = o.caps[id];
    if (p && size && caps) sc[id] = scenarios(p, size, caps);
  }
  const seen = new Map<string, Machine>();
  for (const { record: r } of stored) {
    if (!r.size.measured) continue;
    const x = machineOf(r);
    const k = JSON.stringify(x);
    seen.set(k, { ...x, attempts: (seen.get(k)?.attempts ?? 0) + 1 });
  }
  const machines = [...seen.values()].sort((a, b) => a.provider.localeCompare(b.provider) || b.attempts - a.attempts);
  const times = stored.map((s) => s.record.started_at).sort();
  return {
    simulated, mode: m.mode, run_id: o.runId, generated_from: path, harness: m.harness, started_at: times[0] ?? null, ended_at: times.at(-1) ?? null, stopped: m.stopped, leftovers: m.leftovers,
    price_file: o.prices.file, price_age_days: age, warnings, cases, machines, scenarios: sc,
  };
}

/** Values come from inside a sandbox, so they are cut short and cannot break a Markdown table. */
function machineOf(r: BenchRecord): Machine {
  const m: Record<string, unknown> = { ...r.size.measured, image: r.versions.image, region: r.region.provider };
  const text = (k: string): string => (typeof m[k] === 'string' || typeof m[k] === 'number' ? String(m[k]).replace(/[^\w .,:()@/+-]/g, '').slice(0, 80) : '');
  const gib = (k: string, unit: number): number | null => (typeof m[k] === 'number' ? Math.round((10 * m[k]) / unit) / 10 : null);
  return {
    provider: r.provider, cpu: text('cpu_model'), cpu_id: ['cpu_vendor', 'cpu_family', 'cpu_model_id', 'cpu_stepping'].map(text).filter(Boolean).join(' '),
    cpus: typeof m['visible_cpus'] === 'number' ? m['visible_cpus'] : null, mem_gib: gib('mem_total_kib', 2 ** 20), disk_gib: gib('disk_total_bytes', 2 ** 30), fs: text('disk_fs'),
    image: text('image'), os: text('os'), region: text('region'), near: [text('net_colo'), text('net_country')].filter(Boolean).join(' '), attempts: 0,
  };
}

const usd = (v: number | null): string => (v === null ? '' : v === 0 ? '$0' : v < 0.01 ? `$${v.toPrecision(3)}` : `$${v.toFixed(v < 1 ? 4 : 2)}`);
const ms = (v: number | null): string => (v === null ? '' : v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${v.toFixed(v < 10 ? 1 : 0)} ms`);
const pct = (v: number | null): string => (v === null ? '' : `${(100 * v).toFixed(1)}%`);
const CLASS_NAMES: Record<string, string> = { fast_start: 'Fast-start sandboxes', persistent_computer: 'Persistent computers', other: 'Other products', control: 'Controls' };

export function toMarkdown(r: Report): string {
  const L: string[] = [];
  L.push(`# ${r.simulated ? 'SIMULATED ' : ''}benchmark report: ${r.run_id}`, '');
  for (const w of r.warnings) L.push(`> **${w}**`, '');
  L.push(`Harness ${r.harness}. Attempts started ${r.started_at ?? 'never'} to ${r.ended_at ?? 'never'}. Prices from ${r.price_file}, ${r.price_age_days} days old.`, '');
  L.push('Disclosure: the author founded DEDICAT, which sells dedicated server hosting. No provider can pay for placement.', '');

  const classes = [...new Set(r.cases.map((c) => c.provider_class))];
  L.push('## Cost per completed agent task', '', 'Ranked within a class only. Lower is better. Providers whose intervals overlap are tied.', '');
  for (const cl of classes) {
    const names = [...new Set(r.cases.filter((c) => c.provider_class === cl && c.suite === 'agent_task').map((c) => c.case))];
    if (!names.length) continue;
    L.push(`### ${CLASS_NAMES[cl] ?? cl}`, '');
    for (const n of names) {
      const rows = r.cases.filter((c) => c.provider_class === cl && c.suite === 'agent_task' && c.case === n);
      const v = (c: CaseReport): number => (typeof c.cost_per_success_usd === 'number' ? c.cost_per_success_usd : Infinity);
      rows.sort((a, b) => v(a) - v(b));
      L.push(`**${n}**`, '', '| Provider | Cost per completed task | 95% interval | Completed | Task time p50 | Task time p95 | n | Notes |', '|---|---:|---|---|---:|---:|---:|---|');
      rows.forEach((c, i) => {
        const prev = rows[i - 1];
        const notes = [
          c.below_reliability_threshold ? 'below reliability threshold' : '',
          c.cost_basis === 'upper_bound' ? 'cost is an upper bound' : '',
          prev?.cost_ci95 && c.cost_ci95 && c.cost_ci95[0] <= prev.cost_ci95[1] ? `tied with ${prev.provider}` : '',
          c.counts.skipped ? `${c.counts.skipped} skipped` : '',
        ].filter(Boolean).join('; ');
        const t = c.timings['work_ms'];
        const cost = c.cost_per_success_usd === 'not completed' ? 'not completed' : usd(c.cost_per_success_usd);
        L.push(`| ${c.provider} | ${cost} | ${c.cost_ci95 ? `${usd(c.cost_ci95[0])} to ${usd(c.cost_ci95[1])}` : `needs ${MIN_BATCHES}+ batches`} | ${pct(c.success_rate)}${c.success_ci95 ? ` (${pct(c.success_ci95[0])} to ${pct(c.success_ci95[1])})` : ''} | ${ms(t?.p50 ?? null)} | ${ms(t?.p95 ?? null)} | ${t?.n ?? 0} | ${notes} |`);
      });
      L.push('');
    }
  }

  L.push('## All attempts by status', '', '`unsupported` is a missing feature, not a failure. `quota` is an account limit. `harness_error` is our fault and is left out of scores.', '');
  L.push(`| Provider | Suite | Case | ${STATUSES.join(' | ')} | voided |`, `|---|---|---|${STATUSES.map(() => '---:|').join('')}---:|`);
  for (const c of r.cases) L.push(`| ${c.provider} | ${c.suite} | ${c.case} | ${STATUSES.map((s) => c.counts[s]).join(' | ')} | ${c.voided} |`);
  L.push('');

  const main: Record<string, string[]> = { startup: ['first_output_ms', 'create_ms', 'warm_exec_ms'], pause_resume: ['pause_ms', 'resume_first_output_ms', 'memory_read_after_ms', 'pg_first_query_ms'], isolation: ['delisted_ms'], agent_task: ['work_ms', 'setup_ms', 'transport_overhead_ms'], yabs: ['yabs_ms'] };
  L.push('## Timings of successful attempts', '', 'p99 is blank below 500 samples. Intervals resample whole batches.', '', '| Provider | Suite | Case | Timing | n | p50 | p50 95% interval | p95 | p99 | min | max |', '|---|---|---|---|---:|---:|---|---:|---:|---:|---:|');
  for (const c of r.cases) {
    for (const t of main[c.suite] ?? []) {
      const s = c.timings[t];
      if (s) L.push(`| ${c.provider} | ${c.suite} | ${c.case} | ${t} | ${s.n} | ${ms(s.p50)} | ${s.p50_ci95 ? `${ms(s.p50_ci95[0])} to ${ms(s.p50_ci95[1])}` : ''} | ${ms(s.p95)} | ${ms(s.p99)} | ${ms(s.min)} | ${ms(s.max)} |`);
    }
  }
  L.push('');

  if (r.machines.length) {
    L.push('## Machines seen from inside', '', 'What each sandbox reported about itself, not what was sold. The CPU ID is vendor, family, model and stepping, for hosts that hide the CPU name. Memory type and drive model are not shown to a sandbox. Image and region are blank where the provider does not name them. Near is the closest Cloudflare site to the sandbox: a hint about its region, not proof. The raw records hold more.', '', '| Provider | CPU | CPU ID | Visible CPUs | Memory | Disk | File system | Image | OS | Region | Near | Attempts |', '|---|---|---|---:|---:|---:|---|---|---|---|---|---:|');
    const gib = (v: number | null): string => (v === null ? '' : `${v} GiB`);
    for (const x of r.machines) L.push(`| ${x.provider} | ${x.cpu} | ${x.cpu_id} | ${x.cpus ?? ''} | ${gib(x.mem_gib)} | ${gib(x.disk_gib)} | ${x.fs} | ${x.image} | ${x.os} | ${x.region} | ${x.near} | ${x.attempts} |`);
    L.push('');
  }

  const pr = r.cases.filter((c) => c.suite === 'pause_resume');
  if (pr.length) {
    const props = ['files_intact', 'same_process', 'memory_intact', 'counter_increasing', 'server_answers', 'outbound_network', 'pg_connection_kept'];
    L.push('## What survived a pause', '', 'Passed over checked. A restarted process fails the memory check even if its files survived.', '', `| Provider | Case | ${props.join(' | ')} |`, `|---|---|${props.map(() => '---|').join('')}`);
    for (const c of pr) L.push(`| ${c.provider} | ${c.case} | ${props.map((p) => (c.checks[p] ? `${c.checks[p].passed}/${c.checks[p].checked}` : 'not checked')).join(' | ')} |`);
    L.push('');
  }

  const iso = r.cases.filter((c) => c.suite === 'isolation');
  if (iso.length) {
    const props = ['files_private', 'processes_private', 'network_private', 'delisted', 'files_cleared', 'processes_cleared', 'ports_closed', 'outbound_open'];
    L.push('## Cleanup and isolation', '', 'Yes over checked. The first three look from a second sandbox of the same account, the rest after the delete, from a new one. `network_private` and `outbound_open` describe the default and are not scored. This is not a security audit.', '', `| Provider | Case | ${props.join(' | ')} |`, `|---|---|${props.map(() => '---|').join('')}`);
    for (const c of iso) L.push(`| ${c.provider} | ${c.case} | ${props.map((p) => (c.checks[p] ? `${c.checks[p].passed}/${c.checks[p].checked}` : 'not checked')).join(' | ')} |`);
    L.push('');
  }

  if (Object.keys(r.scenarios).length) {
    L.push('## Cost scenarios', '', `List prices, no free credits. The agent month is 8 hours a day for 21 days with ${100 * ASSUMED_ACTIVE}% CPU use, which only matters where CPU is billed on active time.`, '', '| Provider | 1,000 thirty-second commands | Idle 8 h, running | Idle 8 h, paused | Agent month | Plan fee per month | Fee per task at 1,000 | Fee per task at 100,000 |', '|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const [id, s] of Object.entries(r.scenarios)) L.push(`| ${id} | ${usd(s.thousand_30s_commands)} | ${usd(s.idle_8h_running)} | ${s.idle_8h_paused === null ? 'no pause' : usd(s.idle_8h_paused)} | ${usd(s.agent_8h_x_21_days)} | ${usd(s.plan_usd_month)} | ${usd(s.plan_per_task_at_1000)} | ${usd(s.plan_per_task_at_100000)} |`);
    L.push('');
  }
  const gaps = r.cases.filter((c) => c.cost_gaps.length);
  if (gaps.length) L.push('## Charges not included', '', ...[...new Set(gaps.map((c) => `- ${c.provider}: ${c.cost_gaps.join(', ')}`))], '');
  L.push('## Trace a number', '', `\`pnpm bench explain <provider>/<suite>/<case>/<timing> --run ${r.run_id}\` lists the raw records behind any timing.`, '');
  return L.join('\n');
}

type Cell = string | number | boolean | null | undefined;
const cell = (v: Cell): string => {
  const s = v === null || v === undefined ? '' : String(v);
  // A leading = + - @ can run as a formula in a spreadsheet.
  const safe = /^[=+@]|^-(?!\d)/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export function toCsv(r: Report): string {
  const head = ['simulated', 'mode', 'run_id', 'provider', 'provider_class', 'suite', 'case', 'metric', 'n', 'p50', 'p95', 'p99', 'min', 'max', 'p50_low', 'p50_high', 'success_rate', 'success_low', 'success_high', 'cost_per_success_usd', 'cost_basis'];
  const rows = r.cases.flatMap((c): Cell[][] => {
    const id = [r.simulated ? 'SIMULATED' : 'false', r.mode, r.run_id, c.provider, c.provider_class, c.suite, c.case];
    const tail = [c.success_rate, c.success_ci95?.[0], c.success_ci95?.[1], c.cost_per_success_usd, c.cost_basis];
    const t = Object.entries(c.timings);
    if (!t.length) return [[...id, '', 0, ...Array<null>(7).fill(null), ...tail]];
    return t.map(([k, s]) => [...id, k, s.n, s.p50, s.p95, s.p99, s.min, s.max, s.p50_ci95?.[0], s.p50_ci95?.[1], ...tail]);
  });
  return [head, ...rows].map((x) => x.map(cell).join(',')).join('\n') + '\n';
}

export interface CompareRow extends Comparison {
  key: string;
}
export function compareRuns(a: StoredRecord[], b: StoredRecord[]): CompareRow[] {
  const main = { startup: 'first_output_ms', pause_resume: 'resume_first_output_ms', agent_task: 'work_ms', yabs: 'yabs_ms' } as Record<string, string>;
  const keys = new Set([...a, ...b].map(({ record: r }) => `${r.provider}/${r.suite}/${r.case}/${main[r.suite] ?? 'create_ms'}`));
  return [...keys].sort().map((key) => {
    const ref = parseMetric(key);
    const pick = (x: StoredRecord[]): Sample[] => selectTiming(x, ref).map(({ record: r }) => sampleOf(r, r.timings_ms[ref.metric] as number));
    return { key, ...compareMedians(pick(a), pick(b), key) };
  });
}
