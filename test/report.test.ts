import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../core/config.ts';
import { fastConfig } from '../core/fast.ts';
import { loadRecords } from '../core/records.ts';
import { rawPath } from '../core/runner.ts';
import type { BenchRecord, Capabilities, Status } from '../core/types.ts';
import { buildReport, compareRuns, parseMetric, selectTiming, toCsv, toMarkdown } from '../report/report.ts';
import { sha256 } from '../suites/fixtures.ts';
import { makeYabs } from '../suites/yabs.ts';
import { bench, caseOf, cfg, prices, quickStartup, ROOT, RUN, tmp } from './helpers.ts';

const CAPS: Capabilities = { pause: 'yes', pausePreservesMemory: 'yes', snapshot: 'yes', fork: 'no', exposePort: 'no', customImage: 'no', labels: 'yes' };
const build = (dir: string, over = {}) => buildReport({ resultsDir: dir, runId: RUN, prices, allowStalePrices: true, caps: { fake: CAPS }, ...over });

/** A real run supplies valid records, which the tests then edit. */
async function rows(dir: string, edits: Partial<BenchRecord>[]): Promise<void> {
  const b = bench({}, dir);
  await b.run(cfg(quickStartup()));
  const p = rawPath(dir, RUN);
  const one = loadRecords(p)[0]?.record as BenchRecord;
  writeFileSync(p, '');
  edits.forEach((e, i) => {
    const status: Status = e.status ?? 'ok';
    const error = status === 'ok' ? null : { type: 'X', message: 'x', provider_code: null, http_status: null };
    appendFileSync(p, JSON.stringify({ ...one, attempt: i + 1, attempt_key: `k${i}`, batch_id: `b${i}`, ...e, status, error }) + '\n');
  });
}
const cost = (usd: number) => ({ estimated: usd, basis: 'measured' as const, billed: null, price_file: 'x' });

describe('report', () => {
  it('charges failed attempts to the successes, and leaves out our own errors', async () => {
    const dir = tmp();
    await rows(dir, [{ cost_usd: cost(1) }, { cost_usd: cost(1) }, { status: 'failed', cost_usd: cost(4) }, { status: 'harness_error', cost_usd: cost(50) }, { status: 'quota', cost_usd: cost(0) }]);
    const c = build(dir).cases[0];
    expect(c?.cost_per_success_usd).toBeCloseTo(3);
    expect(c?.success_rate).toBeCloseTo(2 / 3);
    expect(c?.counts).toMatchObject({ ok: 2, failed: 1, harness_error: 1, quota: 1 });
    expect(c?.below_reliability_threshold).toBe(true);
  });
  it('says "not completed" instead of infinity or zero', async () => {
    const dir = tmp();
    await rows(dir, [{ status: 'failed', cost_usd: cost(4) }]);
    expect(build(dir).cases[0]?.cost_per_success_usd).toBe('not completed');
  });
  it('never scores an unsupported feature', async () => {
    const dir = tmp();
    await rows(dir, [{ status: 'unsupported', usage: null, cost_usd: { estimated: null, basis: null, billed: null, price_file: null } }]);
    expect(build(dir).cases[0]).toMatchObject({ success_rate: null, success_ci95: null, cost_per_success_usd: null, below_reliability_threshold: false });
  });
  it('lists each kind of machine a provider gave us', async () => {
    const dir = tmp();
    const on = (cpu_model: string) => ({ size: { requested: null, documented: null, measured: { cpu_model, cpu_vendor: 'AuthenticAMD', cpu_family: '25', visible_cpus: 2, mem_total_kib: 4 * 2 ** 20, disk_fs: 'ext4' } } });
    await rows(dir, [on('AMD'), on('AMD'), on('Intel | x')]);
    const r = build(dir);
    expect(r.machines.map((m) => [m.cpu, m.attempts])).toEqual([['AMD', 2], ['Intel  x', 1]]);
    expect(toMarkdown(r)).toContain('| fake | AMD | AuthenticAMD 25 | 2 | 4 GiB |  | ext4 |  |  |  |  | 2 |');
  });
  it('keeps voided records but does not count them', async () => {
    const dir = tmp();
    await rows(dir, [{}, { status: 'failed', void: 'controller saturated' }]);
    expect(build(dir).cases[0]).toMatchObject({ voided: 1, success_rate: 1 });
  });
  it('labels simulated output everywhere, and refuses to mix it with real records', async () => {
    const dir = tmp();
    await rows(dir, [{}, {}]);
    const r = build(dir);
    expect(toMarkdown(r).startsWith('# SIMULATED')).toBe(true);
    for (const l of toCsv(r).trim().split('\n').slice(1)) expect(l.startsWith('SIMULATED,')).toBe(true);
    await rows(dir, [{ simulated: true }, { simulated: false }]);
    expect(() => build(dir)).toThrow(/mixes/);
  });
  it('refuses old prices unless told otherwise, and then warns', async () => {
    const dir = tmp();
    await rows(dir, [{}]);
    const old = { ...prices, checked: '2020-01-01' };
    expect(() => build(dir, { prices: old, allowStalePrices: false })).toThrow(/days old/);
    expect(build(dir, { prices: old }).warnings.join()).toMatch(/STALE/);
  });
  it('traces a published median back to exactly its records', async () => {
    const dir = tmp();
    await rows(dir, [10, 20, 30].map((v) => ({ timings_ms: { first_output_ms: v } })));
    const used = selectTiming(loadRecords(rawPath(dir, RUN)), parseMetric('fake/startup/single/first_output_ms'));
    expect(used.map((u) => u.line)).toEqual([1, 2, 3]);
    expect(build(dir).cases[0]?.timings['first_output_ms']?.p50).toBe(20);
  });
  it('compares two runs and calls equal ones a tie', async () => {
    const [a, b] = [tmp(), tmp()];
    const many = (base: number) => Array.from({ length: 12 }, (_, i) => ({ timings_ms: { first_output_ms: base + (i % 4) } }));
    await rows(a, many(100));
    await rows(b, many(200));
    const [ra, rb] = [loadRecords(rawPath(a, RUN)), loadRecords(rawPath(b, RUN))];
    expect(compareRuns(ra, ra)[0]?.verdict).toBe('tie');
    expect(compareRuns(ra, rb)[0]?.verdict).toBe('a_lower');
  });
});

describe('fast mode', () => {
  it('cuts every shipped config down to short waits and small samples, and merges repeats', () => {
    for (const n of ['smoke', 'quick', 'full']) {
      const f = fastConfig(loadConfig(join(ROOT, 'configs', `${n}.yaml`)), 10);
      for (const c of f.suites.flatMap((s) => s.cases)) {
        expect(c.batches * c.per_batch).toBeLessThanOrEqual(2);
        expect(c.burst).toBeLessThanOrEqual(10);
        expect(Number(c.options['pause_s'] ?? 0)).toBeLessThanOrEqual(30);
        expect(Number(c.options['state_check_s'] ?? 0)).toBeLessThanOrEqual(10);
        expect(c.id.endsWith('_fast')).toBe(true);
      }
    }
    const pauses = fastConfig(loadConfig(join(ROOT, 'configs', 'full.yaml')), 10).suites.find((s) => s.suite === 'pause_resume')?.cases;
    expect(pauses?.map((c) => c.id)).toEqual(['light_5m_fast', 'heavy_5m_fast', 'postgres_5m_fast']);
  });
  it('stops starting work at the time limit, keeps what finished, and can resume', async () => {
    const b = bench();
    const c = cfg(quickStartup({ batches: 2, options: { state_check_s: 0, measure_size: false } }));
    const s = await b.run(c, { maxMinutes: 0 });
    expect(s).toMatchObject({ completed: 0, leftovers: 0 });
    expect(s.stopped).toMatch(/minute limit/);
    expect((await b.run(c)).completed).toBe(2);
  });
  it('is labeled in the report', async () => {
    const b = bench();
    await b.run(cfg(quickStartup()), { mode: 'fast' });
    expect(toMarkdown(build(b.dir))).toContain('FAST MODE');
  });
});

describe('yabs', () => {
  const setup = (script: string, sum = sha256(script)) => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'yabs.sh'), script);
    writeFileSync(join(dir, 'LOCK.json'), JSON.stringify({ commit: 'c'.repeat(40), sha256: sum }));
    return new Map([['yabs', makeYabs(dir)]]);
  };
  const go = async (suites: ReturnType<typeof setup>) => {
    const b = bench();
    await b.run(cfg([{ suite: 'yabs', cases: [caseOf({ id: 'baseline' })] }]), { suites });
    return loadRecords(rawPath(b.dir, RUN))[0]?.record;
  };
  // A stand-in, not YABS. It only checks how we call it and read its output.
  const stub = `[ "$*" = "-n -g -i -w yabs.json" ] || exit 9\necho '{"fio":[{"bs":"4k"}],"iperf":[]}' > yabs.json\n`;
  it('runs the pinned copy, without Geekbench, and records which parts ran', async () => {
    const r = await go(setup(stub));
    expect(r?.error).toBeNull();
    expect(r?.metrics).toMatchObject({ exit_code: 0, flags: ['-n', '-g', '-i'] });
    expect(r?.verification['parts_with_results']).toEqual(['fio']);
  });
  it('refuses a copy that does not match its checksum', async () => {
    expect((await go(setup(stub, '0'.repeat(64))))?.status).toBe('harness_error');
  });
  it('is skipped, not failed, until it is vendored', async () => {
    expect((await go(new Map([['yabs', makeYabs(tmp())]])))?.status).toBe('skipped');
  });
});

describe('command line', () => {
  const cli = (args: string[], env: Record<string, string> = {}): { code: number; text: string } => {
    try {
      return { code: 0, text: execFileSync(process.execPath, [join(ROOT, 'cli', 'main.ts'), ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: 'pipe' }) };
    } catch (e) {
      const x = e as { status: number; stdout: string; stderr: string };
      return { code: x.status, text: x.stdout + x.stderr };
    }
  };
  const base = ['run', '--config', 'smoke', '--results', tmp()];
  it.each([
    [[...base, '--providers', 'isorun'], {}, /--live/],
    [[...base, '--providers', 'isorun', '--live'], {}, /needs --budget/],
    [[...base, '--providers', 'isorun', '--live', '--budget', '1'], {}, /needs ISORUN_API_KEY/],
    [[...base, '--providers', 'fake,e2b', '--live', '--budget', '1'], { E2B_API_KEY: 'x' }, /Do not mix/],
    [[...base, '--simulate', '--budget', 'lots'], {}, /must be a number/],
  ])('refuses %j', (args, env, why) => {
    const r = cli(args, env);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(why);
  });
  it('runs the whole flow against the simulator', () => {
    const results = tmp();
    const cfgFile = join(results, 'c.yaml');
    writeFileSync(cfgFile, 'name: t\nsize: { vcpus: 2, memGiB: 4, diskGiB: 10 }\nbudget: { run_usd: 1, provider_usd: 1, day_usd: 1 }\nsuites:\n  - suite: startup\n    cases: [{ id: s, batches: 2, options: { state_check_s: 0 } }]\n');
    const r = cli(['run', '--config', cfgFile, '--simulate', '--results', results]);
    expect(r.text).toContain('SIMULATED');
    const id = /bench report (\w+)/.exec(r.text)?.[1] as string;
    const rep = cli(['report', id, '--results', results]);
    const md = rep.text.trim().split('\n').find((l) => l.endsWith('SIMULATED-report.md')) as string;
    expect(readFileSync(md, 'utf8')).toContain('No provider can pay for placement');
    expect(cli(['explain', 'fake/startup/s/first_output_ms', '--run', id, '--results', results]).text).toMatch(/2 records used/);
    expect(cli(['resume', id, '--results', results]).text).toContain('0 attempts finished, 2 already done');
    expect(cli(['reap', '--results', results]).text).toContain('0 found');
  });
});
