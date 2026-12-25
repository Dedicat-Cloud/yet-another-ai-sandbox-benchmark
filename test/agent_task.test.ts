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
    expect(r?.versions.trace).toBe('node-rate-limiter@1');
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

it('reads test reports strictly', () => {
  expect(passedTests('tap', 'TAP version 13\nok 1 - a\nnot ok 2 - b\n    ok 1 - nested\n')).toEqual({ passed: ['a'], failed: ['b'] });
  expect(passedTests('junit', '<testcase classname="x" name="a" time="1"/><testcase name="b"><failure>no</failure></testcase><testcase name="c"><skipped/></testcase>')).toEqual({ passed: ['a'], failed: ['b', 'c'] });
});
