import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Budget } from '../core/budget.ts';
import { conform } from '../core/conform.ts';
import { Ledger } from '../core/ledger.ts';
import { loadRecords, type StoredRecord } from '../core/records.ts';
import { ledgerPath, rawPath, readManifest, type RunOptions } from '../core/runner.ts';
import type { BenchRecord, SandboxProvider } from '../core/types.ts';
import { densities, metalConfig } from '../metal/config.ts';
import { best, compareTasks, hourly, levels, serverHourly, serverPrice, type Server } from '../metal/cost.ts';
import { buildMetal, metalMarkdown } from '../metal/report.ts';
import { capacity, FirecrackerProvider, type HostFacts } from '../providers/firecracker/index.ts';
import { bench, caseOf, cfg, prices, ROOT, RUN, tmp } from './helpers.ts';

const SIZE = { vcpus: 2, memGiB: 4, diskGiB: 10 };
const SERVER: Server = { monthlyUsd: 730, opsMonthlyUsd: 0, memGiB: 64, threads: 16 };
const book = { ...prices, providers: { ...prices.providers, firecracker: serverPrice(SERVER, SIZE, 10) } };

function make(binary = [process.execPath, join(ROOT, 'test', 'stub-firecracker.ts')]): { p: FirecrackerProvider; dir: string; state: string } {
  const dir = tmp();
  const assetsDir = join(dir, 'assets');
  const state = join(dir, 'state');
  mkdirSync(assetsDir);
  for (const f of ['vmlinux', 'rootfs.ext4', 'scratch.ext4']) writeFileSync(join(assetsDir, f), 'x');
  const p = new FirecrackerProvider({ stateDir: state, assetsDir, version: 'stub', network: false, binary, workdir: (n) => join(state, 'vms', n, 'guest') });
  // The test machine is smaller than a server.
  return { p, dir, state };
}
const go = async (m: ReturnType<typeof make>, suites: Parameters<typeof cfg>[0], over: Partial<RunOptions> = {}): Promise<BenchRecord[]> => {
  const b = bench({}, m.dir);
  await b.run(cfg(suites, { create_timeout_s: 30 }), { providers: new Map<string, SandboxProvider>([['firecracker', m.p]]), prices: book, simulated: false, classOf: () => 'other', ...over });
  return loadRecords(rawPath(m.dir, RUN)).map((x) => x.record);
};
const strays = (state: string): string => {
  try {
    return execFileSync('sh', ['-c', `sleep 0.6; grep -lF '${state}' /proc/[0-9]*/environ 2>/dev/null | wc -l`], { encoding: 'utf8' }).trim();
  } catch {
    return '0';
  }
};

describe('Firecracker runner, against a stand-in for the binary', () => {
  let state = '';
  afterEach(() => {
    expect(readdirSync(join(state, 'vms'))).toEqual([]);
    expect(readdirSync(join(state, 'snapshots'))).toEqual([]);
    expect(strays(state)).toBe('0');
  });

  it('passes the conformance test, including pause, snapshot and copy', async () => {
    const m = make();
    state = m.state;
    const res = await conform(m.p, { runId: RUN, ledger: new Ledger(ledgerPath(m.dir)), budget: new Budget(join(m.dir, 's.jsonl'), { runUsd: 99, providerUsd: 99, dayUsd: 99 }, RUN, true), prices: book, log: () => undefined }, { size: SIZE, image: null, ttlSeconds: 300, createTimeoutMs: 30_000 }, true);
    expect(res.filter((r) => r.result !== 'pass')).toEqual([]);
  });

  it('runs the same startup and pause suites as hosted providers', async () => {
    const m = make();
    state = m.state;
    const rs = await go(m, [
      { suite: 'startup', cases: [caseOf({ id: 's', options: { alive_check_s: 0 } })] },
      { suite: 'pause_resume', cases: [caseOf({ id: 'p', options: { pause_s: 0.3, mem_mb: 8 } })] },
    ]);
    expect(rs.map((r) => r.error)).toEqual([null, null]);
    expect(rs.find((r) => r.suite === 'pause_resume')?.verification).toMatchObject({ files_intact: true, same_process: true, memory_intact: true, counter_increasing: true, server_answers: true });
    expect(rs[0]).toMatchObject({ simulated: false, provider_class: 'other', region: { controller: null } });
  });

  it('explains a VM that will not start, and leaves nothing', async () => {
    const m = make(['sh', '-c', 'echo "no KVM here" >&2; exit 1', 'x']);
    state = m.state;
    const [r] = await go(m, [{ suite: 'startup', cases: [caseOf({ id: 's' })] }]);
    expect(r?.status).toBe('failed');
    expect(r?.error?.message).toContain('no KVM here');
  });

  it('refuses names that could reach outside its folder', async () => {
    const m = make();
    state = m.state;
    await expect(m.p.destroy({ name: '../../etc' })).rejects.toThrow(/odd VM name/);
    expect(existsSync('/etc')).toBe(true);
  });
});

describe('capacity and density', () => {
  it('is limited by memory first, then by CPU', () => {
    expect(capacity(SIZE, { memGiB: 66, threads: 64 }, 1)).toBe(16);
    expect(capacity(SIZE, { memGiB: 256, threads: 16 }, 1)).toBe(8);
    expect(capacity(SIZE, { memGiB: 256, threads: 16 }, 4)).toBe(32);
    expect(capacity(SIZE, { memGiB: 3, threads: 16 }, 4)).toBe(0);
  });
  it('steps up to exactly the maximum', () => {
    expect(densities(1)).toEqual([1]);
    expect(densities(20)).toEqual([1, 2, 4, 8, 16, 20]);
  });
  it('fast mode uses three levels and short waits', () => {
    const c = metalConfig({ size: SIZE, max: 40, fast: true });
    expect(c.suites.find((s) => s.suite === 'agent_task')?.cases.map((x) => x.burst)).toEqual([1, 20, 40, 1, 20, 40]);
    for (const x of c.suites.flatMap((s) => s.cases)) expect(Number(x.options['pause_s'] ?? 0)).toBeLessThanOrEqual(30);
  });
});

/** Hand-made records: `n` tasks at once, taking `wallS` seconds together. */
function unit(n: number, wallS: number, bad = 0, batch = 0): StoredRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    file: 'f', line: i, record: {
      suite: 'agent_task', case: `node_x${n}`, batch_id: `b${batch}`, attempt: batch * n + i + 1, provider: 'firecracker', status: i < bad ? 'failed' : 'ok', void: null, simulated: false, versions: { trace: 't@1' },
      timings_ms: { work_ms: 1000 * wallS }, metrics: { unit_size: n, unit_wall_ms: wallS * 1000 }, usage: { segments: [{ state: 'running', ms: wallS * 1000 }], size: SIZE, cpuActiveMs: wallS * 500, creations: 1, egressGiB: null },
      cost_usd: { estimated: 0.02 },
    } as unknown as BenchRecord,
  }));
}

describe('cost comparison', () => {
  // $730 a month is $1 an hour.
  it('works out cost per task from the server\'s whole cost and real throughput', () => {
    expect(serverHourly(SERVER)).toBeCloseTo(1);
    const ls = levels([...unit(1, 36), ...unit(1, 36, 0, 1), ...unit(10, 72)], SERVER);
    expect(ls.map((l) => [l.density, l.units, l.tasks_per_hour, l.usd_per_task_full])).toEqual([[1, 2, expect.closeTo(100), expect.closeTo(0.01)], [10, 1, expect.closeTo(500), expect.closeTo(0.002)]]);
    expect(best(ls)?.density).toBe(10);
  });
  it('does not pick a faster level that loses tasks', () => {
    expect(best(levels([...unit(1, 36), ...unit(10, 40, 2)], SERVER))?.density).toBe(1);
  });
  it('finds how busy the server must be to beat a hosted provider', () => {
    const b = best(levels(unit(10, 72), SERVER));
    const rows = compareTasks({ best: b as NonNullable<typeof b>, alone: unit(1, 36), server: SERVER, hosted: [], prices, sizes: new Map([['e2b', SIZE]]) });
    const e2b = (36 / 3600) * (2 * 0.0504 + 4 * 0.0162);
    expect(rows[0]).toMatchObject({ basis: 'estimate', usd_per_task: expect.closeTo(e2b, 8) as number });
    // 730 / price tasks pay for the server; it can do 500 an hour for 730 hours.
    expect(rows[0]?.break_even_utilization).toBeCloseTo(730 / e2b / (500 * 730), 6);
  });
  it('prefers real hosted runs, charges their failures, and ignores simulated ones', () => {
    const b = best(levels(unit(10, 72), SERVER)) as NonNullable<ReturnType<typeof best>>;
    const as = (xs: StoredRecord[], over: object): StoredRecord[] => xs.map((x) => ({ ...x, record: { ...x.record, provider: 'e2b', ...over } }));
    const base = { best: b, alone: unit(1, 36), server: SERVER, prices, sizes: new Map([['e2b', SIZE]]) };
    expect(compareTasks({ ...base, hosted: as(unit(4, 30, 2), {}) })[0]).toMatchObject({ basis: 'measured', usd_per_task: 0.04 });
    expect(compareTasks({ ...base, hosted: as(unit(4, 30), { simulated: true }) })[0]?.basis).toBe('estimate');
  });
  it('says so when the server can never win', () => {
    const [r] = hourly(prices, new Map([['boat', SIZE]]), { ...SERVER, monthlyUsd: 5000 }, 4);
    expect(r?.break_even_share).toBeGreaterThan(1);
  });
  it('puts the conflict of interest, nested virtualization and estimates up front', async () => {
    const m = make();
    await go(m, [{ suite: 'startup', cases: [caseOf({ id: 's', options: { alive_check_s: 0, measure_size: false } })] }]);
    const host: HostFacts = { cpu: 'c', threads: 16, memGiB: 64, kernel: 'k', arch: 'x64', virtualized: true, kvm: true, free_disk_gib: 1 };
    const md = metalMarkdown(buildMetal({ manifest: readManifest(m.dir, RUN), server: { server: SERVER, host, capacity: 10, cpu_overcommit: 4, size: SIZE, firecracker: 'stub' }, records: [...unit(1, 36), ...unit(10, 72)], hosted: [], prices, sizes: new Map([['e2b', SIZE]]) }));
    for (const s of ['Conflict of interest', 'NOT BARE METAL', 'ESTIMATES', 'single point of failure', '| e2b |']) expect(md).toContain(s);
  });
});
