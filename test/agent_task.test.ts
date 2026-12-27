import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { loadRecords } from '../core/records.ts';
import { rawPath } from '../core/runner.ts';
import { passedTests } from '../suites/fixtures.ts';
import { bench, caseOf, cfg, RUN, type Bench } from './helpers.ts';

const has = (cmd: string): boolean => {
  try {
    execFileSync('sh', ['-c', cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const postgres = has('ls /usr/lib/postgresql/*/bin/initdb') && has('python3 -c "import venv,ensurepip"');
const task = (trace: string) => cfg([{ suite: 'agent_task', cases: [caseOf({ id: 't', options: { trace, think: false } })] }], { create_timeout_s: 30 });
const only = (b: Bench) => loadRecords(rawPath(b.dir, RUN))[0]?.record;

/** Real git, npm, tsc, Python and Postgres, on this machine. */
describe('agent tasks', () => {
  it('1: Node task passes the outside check', async () => {
    const b = bench();
    await b.run(task('node-rate-limiter'));
    const r = only(b);
    expect(r?.error).toBeNull();
    expect(r?.verification).toMatchObject({ files_match: true, tests_passed: 7, tests_failed: 0, tests_missing: [] });
    expect(r?.versions.trace).toBe('node-rate-limiter@2');
    expect(r?.timings_ms['work_ms']).toBeGreaterThan(0);
  }, 180_000);

  it.runIf(postgres)('2: Python and Postgres task passes the outside check', async () => {
    const b = bench();
    await b.run(task('python-postgres-transfers'));
    const r = only(b);
    expect(r?.error).toBeNull();
    expect(r?.verification).toMatchObject({ files_match: true, tests_passed: 6, tests_failed: 0, tests_missing: [] });
  }, 180_000);

  it('fails when the sandbox reports success but the files are wrong', async () => {
    const b = bench();
    const real = b.fake.download.bind(b.fake);
    let edits = 0;
    b.fake.download = async (h, p) => {
      const d = await real(h, p);
      // The third read of this file is the outside check.
      return p.endsWith('src/window.ts') && ++edits > 2 ? Buffer.concat([d, Buffer.from('// tampered\n')]) : d;
    };
    await b.run(task('node-rate-limiter'));
    expect(only(b)?.status).toBe('failed');
    expect(only(b)?.verification['files_match']).toBe(false);
  }, 180_000);
});

const pgPause = cfg([{ suite: 'pause_resume', cases: [caseOf({ id: 'p', options: { pause_s: 0.3, mem_mb: 8, postgres: true } })] }], { create_timeout_s: 30 });

/** A real Postgres and psql, frozen and thawed. The simulator only finds its processes on Linux. */
describe.runIf(process.platform === 'linux' && has('ls /usr/lib/postgresql/*/bin/initdb') && has('command -v psql'))('Postgres connection across a pause', () => {
  it('keeps the connection and times the first statement on it', async () => {
    const b = bench();
    await b.run(pgPause);
    const r = only(b);
    expect(r?.error).toBeNull();
    expect(r?.verification).toMatchObject({ pg_client_alive: true, pg_connection_kept: true, same_process: true });
    expect(r?.timings_ms['pg_query_before_ms']).toBeGreaterThan(0);
    expect(r?.timings_ms['pg_first_query_ms']).toBeGreaterThan(0);
  }, 180_000);

  // The simulator ends the server too, except as root, where Postgres runs under su and loses the simulator's marker.
  it('shows a lost connection when the client was restarted, and times a new one only if the server is up', async () => {
    const b = bench({ faults: { restartOnResume: true } });
    await b.run(pgPause);
    const r = only(b);
    expect(r?.verification).toMatchObject({ pg_client_alive: false, pg_connection_kept: false });
    expect(r?.timings_ms['pg_first_query_ms']).toBeNull();
    if (r?.verification['pg_server_answers']) expect(r.timings_ms['pg_reconnect_ms']).toBeGreaterThan(0);
    else expect(r?.timings_ms['pg_reconnect_ms']).toBeNull();
  }, 180_000);
});

it('reads test reports strictly', () => {
  expect(passedTests('tap', 'TAP version 13\nok 1 - a\nnot ok 2 - b\n    ok 1 - nested\n')).toEqual({ passed: ['a'], failed: ['b'] });
  expect(passedTests('junit', '<testcase classname="x" name="a" time="1"/><testcase name="b"><failure>no</failure></testcase><testcase name="c"><skipped/></testcase>')).toEqual({ passed: ['a'], failed: ['b', 'c'] });
});
