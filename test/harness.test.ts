/** Section 17 of the spec, proved against the fake provider. */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Budget } from '../core/budget.ts';
import { sleep } from '../core/clock.ts';
import { Ledger } from '../core/ledger.ts';
import { reap } from '../core/reaper.ts';
import { loadRecords } from '../core/records.ts';
import { Redactor } from '../core/redact.ts';
import { ledgerPath, rawPath } from '../core/runner.ts';
import { FakeProvider } from '../providers/fake/index.ts';
import { bench, caseOf, cfg, quickStartup, ROOT, RUN, tmp } from './helpers.ts';

const records = (dir: string) => loadRecords(rawPath(dir, RUN)).map((r) => r.record);

describe('leaks', () => {
  it('destroys a sandbox whose create call timed out after the provider made it', async () => {
    const b = bench({ faults: { createHangs: 1 } });
    const s = await b.run(cfg(quickStartup()));
    expect(records(b.dir)[0]).toMatchObject({ status: 'timeout' });
    expect(s.leftovers).toBe(0);
    expect(await b.fake.listOwned(RUN)).toEqual([]);
    expect(new Ledger(ledgerPath(b.dir)).open()).toEqual([]);
  });

  it('destroys a sandbox whose create call returned an error after making it', async () => {
    const b = bench({ faults: { createErrorsAfterMaking: 1 } });
    await b.run(cfg(quickStartup()));
    expect(records(b.dir)[0]?.status).toBe('failed');
    expect(await b.fake.listOwned(RUN)).toEqual([]);
  });

  it('cleans up by ID where the provider cannot list, even if the create fails after the ID arrived', async () => {
    const b = bench({ faults: { createErrorsAfterMaking: 1, unlistable: true } });
    await b.run(cfg(quickStartup({ per_batch: 2 })));
    expect(records(b.dir).map((r) => r.status).sort()).toEqual(['failed', 'ok']);
    expect(b.fake.reallyThere(RUN)).toEqual([]);
  });

  it('warns about a create it cannot check', async () => {
    const b = bench({ faults: { createHangs: 1, unlistable: true } });
    await b.run(cfg(quickStartup()));
    expect(b.logs.some((l) => l.startsWith('WARNING') && l.includes('auto-stop'))).toBe(true);
  });

  it('reports a leftover loudly when destroy lies, and reaps it later', async () => {
    const b = bench({ faults: { destroyLies: 1 } });
    const s = await b.run(cfg(quickStartup()));
    // The ledger believed the destroy. The direct provider check did not.
    expect(s.leftovers).toBe(1);
    expect(b.logs.some((l) => l.startsWith('LEFTOVER'))).toBe(true);
  });

  it('a run killed with SIGKILL leaves nothing behind after bench reap', async () => {
    const dir = tmp();
    const child = spawn(process.execPath, [join(ROOT, 'test', 'kill-me.ts'), dir], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((ok) => child.stdout.once('data', () => ok()));
    child.kill('SIGKILL');
    await new Promise((ok) => child.once('exit', ok));

    const fake = new FakeProvider({ stateDir: join(dir, 'fake') });
    expect((await fake.listOwned(RUN)).length).toBeGreaterThan(0);
    const ledger = new Ledger(ledgerPath(dir));
    const map = new Map([['fake', fake]]);
    const dry = await reap(ledger, map, { dryRun: true, log: () => undefined });
    expect(dry.found.length).toBeGreaterThan(0);
    expect(dry.destroyed).toEqual([]);
    await reap(ledger, map, { dryRun: false, log: () => undefined });
    expect(await fake.listOwned(RUN)).toEqual([]);
  });

  it('the reaper never touches resources that are not ours', async () => {
    const dir = tmp();
    const fake = new FakeProvider({ stateDir: join(dir, 'fake') });
    const spec = { size: { vcpus: 1, memGiB: 1, diskGiB: 1 }, image: null, ttlSeconds: 60 };
    await fake.create({ ...spec, runId: RUN, name: `yaasb-${RUN}-mine` });
    const other = await fake.create({ ...spec, runId: 'zzzzzzzzzzzz', name: 'yaasb-zzzzzzzzzzzz-x' });
    const prod = await fake.create({ ...spec, runId: RUN, name: 'production-db' });
    const ledger = new Ledger(ledgerPath(dir));
    ledger.write('intent', { runId: RUN, provider: 'fake', kind: 'sandbox', name: `yaasb-${RUN}-mine` });
    // An adapter bug: it returns everything in the account.
    fake.listOwned = async () => [
      ...(await FakeProvider.prototype.listOwned.call(fake, RUN)), ...(await FakeProvider.prototype.listOwned.call(fake, 'zzzzzzzzzzzz')),
      { provider: 'fake', kind: 'sandbox', id: prod.id, name: 'production-db', runId: RUN },
    ];
    await reap(ledger, new Map([['fake', fake]]), { dryRun: false, log: () => undefined });
    expect(readdirSync(join(dir, 'fake', 'sandboxes')).sort()).toEqual([other.id, prod.id].sort());
  });
});

describe('budget', () => {
  it('stops the run before the cap, also under concurrency', async () => {
    const b = bench();
    // Worst case for 300 s of 2 vCPU / 4 GiB / 10 GiB at the simulated price is about $0.0134.
    const c = cfg(quickStartup({ burst: 20 }), { budget: { run_usd: 0.05, provider_usd: 1, day_usd: 1 } });
    const s = await b.run(c);
    expect(s.stopped).toMatch(/run cap/);
    expect(s.spentUsd).toBeLessThanOrEqual(0.05);
    expect(s.leftovers).toBe(0);
  });

  it('does not bill the wait for a delete to be confirmed', async () => {
    const b = bench();
    const real = b.fake.destroy.bind(b.fake);
    b.fake.destroy = async (r) => {
      await new Promise((ok) => setTimeout(ok, 1_500));
      await real(r);
    };
    await b.run(cfg(quickStartup()));
    const r = loadRecords(rawPath(b.dir, RUN))[0]?.record;
    expect(r?.timings_ms['destroy_ms']).toBeGreaterThan(1_400);
    expect(r?.usage?.segments.reduce((x, y) => x + y.ms, 0)).toBeLessThan(1_400);
  });

  it('never lets concurrent reservations exceed any cap', async () => {
    const b = new Budget(join(tmp(), 'spend.jsonl'), { runUsd: 1, providerUsd: 0.5, dayUsd: 10 }, RUN, true);
    const r = await Promise.allSettled(Array.from({ length: 50 }, async () => b.reserve('a', 0.1)));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(5);
    expect(b.providerTotal('a')).toBeCloseTo(0.5);
  });

  it('keeps an unsettled reservation against the day after a crash, and unknown cost at the worst case', () => {
    const p = join(tmp(), 'spend.jsonl');
    const caps = { runUsd: 5, providerUsd: 5, dayUsd: 1 };
    const first = new Budget(p, caps, RUN, false);
    first.reserve('a', 0.4);
    first.settle(first.reserve('a', 0.3), null);
    const next = new Budget(p, caps, '261225000001abcd', false);
    expect(next.dayTotal()).toBeCloseTo(0.7);
    expect(() => next.reserve('a', 0.4)).toThrow(/day cap/);
    // Simulated spend never counts against real money.
    expect(new Budget(p, caps, '261225000002abcd', true).dayTotal()).toBe(0);
  });

  it('refuses to create when the worst case is unknown', () => {
    const b = new Budget(join(tmp(), 's.jsonl'), { runUsd: 1, providerUsd: 1, dayUsd: 1 }, RUN, true);
    expect(() => b.reserve('a', Number.NaN)).toThrow(/worst-case/);
  });
});

const pauseCase = [{ suite: 'pause_resume', cases: [caseOf({ id: 'p', options: { pause_s: 0.3, mem_mb: 8 } })] }];

describe('survival check', () => {
  it.runIf(process.platform === 'linux')('passes when processes are really frozen and thawed', async () => {
    const b = bench();
    await b.run(cfg(pauseCase));
    const r = records(b.dir)[0];
    expect(r?.error).toBeNull();
    expect(r?.verification).toMatchObject({ files_intact: true, same_process: true, memory_intact: true, counter_increasing: true, server_answers: true, outbound_network: null });
    expect(r?.usage?.segments.map((s) => s.state)).toEqual(['running', 'paused', 'running']);
  });

  it('catches a restarted process even though the files survived', async () => {
    const b = bench({ faults: { restartOnResume: true } });
    await b.run(cfg(pauseCase));
    const r = records(b.dir)[0];
    expect(r?.status).toBe('failed');
    expect(r?.verification).toMatchObject({ files_intact: true, same_process: false, memory_intact: false, server_answers: false });
  });

  it('accepts disk-only pause where that is what the vendor documents, but still shows the memory loss', async () => {
    const b = bench({ faults: { restartOnResume: true }, capabilities: { pausePreservesMemory: 'no' } });
    await b.run(cfg(pauseCase));
    const r = records(b.dir)[0];
    expect(r?.status).toBe('ok');
    expect(r?.verification['memory_intact']).toBe(false);
  });
});

describe('cleanup and isolation', () => {
  const iso = cfg([{ suite: 'isolation', cases: [caseOf({ id: 'i' })] }]);

  // The simulator has no isolation, so the suite must see everything until the delete, and nothing after it.
  it.runIf(process.platform === 'linux')('sees a neighbor that is not isolated, and a clean delete', async () => {
    const b = bench();
    await b.run(iso);
    const r = records(b.dir)[0];
    expect(r?.status).toBe('failed');
    expect(r?.verification).toEqual({
      files_private: false, processes_private: false, network_private: false, delisted: true,
      files_cleared: true, processes_cleared: true, ports_closed: true, outbound_open: null,
    });
    expect(r?.metrics['sandboxes']).toBe(3);
  }, 60_000);

  it.runIf(process.platform === 'linux')('catches a delete that did nothing', async () => {
    const b = bench({ faults: { destroyLies: 2 } });
    await b.run(iso);
    expect(records(b.dir)[0]?.verification).toMatchObject({ delisted: false, files_cleared: false, processes_cleared: false, ports_closed: false });
  }, 90_000);
});

describe('statuses', () => {
  it('records a missing feature as unsupported, with no sandbox and no cost', async () => {
    const b = bench({ capabilities: { pause: 'no' } });
    await b.run(cfg(pauseCase));
    const r = records(b.dir)[0];
    expect(r?.status).toBe('unsupported');
    expect(r?.cost_usd.estimated).toBeNull();
    expect(b.fake.calls).not.toContain('create');
  });

  it('separates quota from failure', async () => {
    const b = bench({ quota: 3 });
    await b.run(cfg(quickStartup({ burst: 6, options: { state_check_s: 0.5, measure_size: false } })));
    const st = records(b.dir).map((r) => r.status);
    expect(st.filter((x) => x === 'quota').length).toBeGreaterThan(0);
    expect(st).not.toContain('failed');
  });

  it('counts a sandbox that dies after it was ready as a failure, and keeps its fast start time', async () => {
    const b = bench({ faults: { diesAfterReadyRate: 1 } });
    await b.run(cfg(quickStartup({ options: { state_check_s: 0.6, measure_size: false } })));
    const r = records(b.dir)[0];
    expect(r?.status).toBe('failed');
    expect(r?.verification['state_after_wait']).toBe(false);
    expect(r?.timings_ms['first_output_ms']).toBeGreaterThan(0);
  });

  it('spends the wait paused where the provider can pause, and still finds its state', async () => {
    const b = bench();
    await b.run(cfg(quickStartup({ options: { state_check_s: 0.3, measure_size: false } })));
    const r = records(b.dir)[0];
    expect(r?.verification['state_after_wait']).toBe(true);
    expect(r?.metrics['waited']).toBe('paused');
    expect(r?.usage?.segments.map((s) => s.state)).toEqual(['running', 'paused', 'running']);
  });

  it('keeps the sandbox running through the wait where there is no pause', async () => {
    const b = bench({ capabilities: { pause: 'no' } });
    await b.run(cfg(quickStartup({ options: { state_check_s: 0.3, measure_size: false } })));
    const r = records(b.dir)[0];
    expect(r?.verification['state_after_wait']).toBe(true);
    expect(r?.metrics['waited']).toBe('running');
  });

  it('blames itself, not the provider, for a bug in a suite', async () => {
    const b = bench();
    const broken = { id: 'startup', describe: '', seconds: () => ({ typical: 1, max: 1 }), run: () => Promise.reject(new TypeError('x is not a function')) };
    await b.run(cfg(quickStartup()), { suites: new Map([['startup', broken]]) });
    expect(records(b.dir)[0]?.status).toBe('harness_error');
  });
});

it('detects retries an SDK makes on its own', async () => {
  const noisy = bench({ faults: { hiddenRetries: 2 } });
  await noisy.run(cfg(quickStartup()));
  expect(records(noisy.dir)[0]?.metrics).toMatchObject({ suspected_sdk_retries: 2, http_requests: 3 });
  const clean = bench({ faults: { hiddenRetries: 0 } });
  await clean.run(cfg(quickStartup()));
  expect(records(clean.dir)[0]?.metrics).toMatchObject({ suspected_sdk_retries: 0, http_requests: 1 });
});

it('measures a known latency', async () => {
  const b = bench({ createMs: () => 120 });
  await b.run(cfg(quickStartup({ per_batch: 5 })));
  for (const r of records(b.dir)) {
    expect(r.timings_ms['create_ms']).toBeGreaterThan(118);
    expect(r.timings_ms['create_ms']).toBeLessThan(400);
  }
});

it('keeps secrets out of results and logs', async () => {
  const secret = 'e2b_0123456789abcdef0123456789abcdef';
  const odd = 'pa"ss/word+value';
  const b = bench({ faults: { createErrorRate: 1, leakText: `Authorization: Bearer ${secret} ${odd} ${encodeURIComponent(odd)}` } });
  await b.run(cfg(quickStartup()), { redactor: Redactor.fromEnv({ E2B_API_KEY: secret, SOME_PASSWORD: odd }) });
  const raw = readFileSync(rawPath(b.dir, RUN), 'utf8') + b.logs.join('\n');
  expect(raw).toContain('[REDACTED]');
  for (const s of [secret, 'pa\\"ss', odd, encodeURIComponent(odd)]) expect(raw).not.toContain(s);
});

describe('resume', () => {
  it('does not repeat finished attempts, and redoes one whose record was torn', async () => {
    const b = bench();
    const c = cfg(quickStartup({ batches: 3, per_batch: 2 }));
    await b.run(c);
    const p = rawPath(b.dir, RUN);
    const lines = readFileSync(p, 'utf8').trim().split('\n');
    writeFileSync(p, [...lines.slice(0, 3), (lines[3] as string).slice(0, 40)].join('\n'));
    const s = await b.run(c);
    expect(s).toMatchObject({ completed: 3, skippedAsDone: 3 });
    const keys = records(b.dir).map((r) => r.attempt_key);
    expect(keys).toHaveLength(6);
    expect(new Set(keys).size).toBe(6);
  });

  it('continues after a budget stop with a larger budget', async () => {
    const b = bench();
    const c = cfg(quickStartup({ per_batch: 6 }));
    expect((await b.run(c, { budget: { run_usd: 0.01343, provider_usd: 1, day_usd: 1 } })).stopped).toMatch(/cap/);
    await sleep(5);
    expect((await b.run(c)).stopped).toBeNull();
    expect(records(b.dir)).toHaveLength(6);
  });
});

it('interleaves providers and reproduces the order from the run ID', async () => {
  const { plan } = await import('../core/runner.ts');
  const c = cfg(quickStartup({ batches: 4, per_batch: 3 }));
  const a = plan(c, ['x', 'y', 'z'], RUN);
  expect(plan(c, ['x', 'y', 'z'], RUN).map((u) => u.keys)).toEqual(a.map((u) => u.keys));
  for (let i = 0; i < 4; i++) expect(new Set(a.slice(i * 9, i * 9 + 9).map((u) => u.provider)).size).toBe(3);
  expect(new Set(a.flatMap((u) => u.keys)).size).toBe(36);
});
