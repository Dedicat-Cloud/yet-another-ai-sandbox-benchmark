import { randomBytes } from 'node:crypto';
import { now, sleep } from '../core/clock.ts';
import { HarnessError, ProviderError, SkipError } from '../core/errors.ts';
import { shq, type Session } from '../core/session.ts';
import { loadTrace, passedTests, sha256, workspace, type Trace } from './fixtures.ts';
import type { AttemptContext, CaseConfig, Suite } from './types.ts';

const traceName = (c: CaseConfig): string => {
  const t = c.options['trace'];
  if (typeof t !== 'string') throw new HarnessError(`Case ${c.id} needs options.trace`);
  return t;
};

/** Installs what the image lacks. Timed on its own and never part of the task time, but its cost is counted. */
export async function setup(ctx: AttemptContext, s: Session, requires: Trace['requires']): Promise<void> {
  const missing: string[] = [];
  for (const r of requires) if ((await s.exec(r.check, 60_000)).exitCode !== 0) missing.push(r.name);
  ctx.draft.metrics['installed_by_us'] = missing;
  if (missing.length === 0) return;
  // The simulator runs on the user's own machine, so it must not install anything.
  if (ctx.simulated) throw new SkipError(`The simulator needs these on this machine: ${missing.join(', ')}`);
  const pick = (k: 'apt' | 'dnf'): string => requires.filter((r) => missing.includes(r.name)).flatMap((r) => r[k]).join(' ');
  const cmd = `set -e
S=; if [ "$(id -u)" != 0 ]; then S="sudo -n"; fi
if command -v apt-get >/dev/null; then $S apt-get update -qq; $S env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${pick('apt')}
elif command -v dnf >/dev/null; then $S dnf install -y -q ${pick('dnf')}
else echo "no supported package manager" >&2; exit 1; fi`;
  const r = await s.exec(cmd, 590_000);
  if (r.exitCode !== 0) throw new ProviderError(`Could not install ${missing.join(', ')}: ${(r.stderr || r.stdout).slice(-300)}`);
}

/** Replays a fixed list of tool calls. No LLM is involved, so every provider does identical work. */
export const agentTask: Suite = {
  id: 'agent_task',
  describe: 'Replay an agent\'s tool calls, then verify the result from outside the sandbox',
  seconds: (c) => {
    const t = loadTrace(traceName(c));
    const think = c.options['think'] === false ? 0 : t.steps.reduce((a, x) => a + x.think_ms, 0) / 1000;
    return { typical: 90 + think, max: 1500 + think };
  },
  async run(ctx) {
    const t = loadTrace(traceName(ctx.case));
    const think = ctx.case.options['think'] !== false;
    const d = ctx.draft;
    d.trace = `${t.id}@${t.version}`;
    d.metrics['think_time'] = think;
    // Built before the sandbox exists, so our own downloads are never on the provider's clock or bill.
    const archive = await workspace(t, ctx.cacheDir);

    const s = await ctx.open({ ttlSeconds: Math.ceil(agentTask.seconds(ctx.case).max) });
    await s.installProbe();
    const t0 = now();
    await setup(ctx, s, t.requires);
    d.timings['setup_ms'] = now() - t0;

    const root = `${s.handle.workdir}/task`;
    const mk = await s.exec(`mkdir -p ${shq(root)}`, 30_000);
    if (mk.exitCode !== 0) throw new ProviderError(`mkdir failed: ${mk.stderr.slice(0, 200)}`);
    const t1 = now();
    await ctx.provider.upload(s.handle, archive, `${root}/w.tgz`);
    d.timings['upload_ms'] = now() - t1;
    d.metrics['upload_bytes'] = archive.length;
    const un = await s.exec(`tar -xzf w.tgz`, 120_000, { cwd: root });
    if (un.exitCode !== 0) throw new ProviderError(`Unpacking failed: ${un.stderr.slice(0, 200)}`);

    const env = { YAASB_NONCE: randomBytes(8).toString('hex'), PGPORT: String(20_000 + (randomBytes(2).readUInt16BE() % 20_000)), CI: '1' };
    const steps: { id: string; outer_ms: number; inner_ms: number | null }[] = [];
    d.metrics['steps'] = steps;
    let thought = 0;
    const start = now();
    try {
      for (const st of t.steps) {
        if (st.tool === 'edit') {
          const e0 = now();
          const path = `${root}/${st.path}`;
          const text = Buffer.from(await ctx.provider.download(s.handle, path)).toString('utf8');
          if (text.split(st.old).length !== 2) throw new HarnessError(`Step ${st.id}: the text to replace must appear exactly once in ${st.path}`);
          await ctx.provider.upload(s.handle, Buffer.from(text.replace(st.old, () => st.new)), path);
          steps.push({ id: st.id, outer_ms: now() - e0, inner_ms: null });
        } else {
          const r = await s.exec(st.cmd, st.timeout_s * 1000, { cwd: st.cwd ? `${root}/${st.cwd}` : root, env });
          steps.push({ id: st.id, outer_ms: r.outerMs, inner_ms: r.innerMs });
          if (r.exitCode !== st.expect.exit) throw new ProviderError(`Step ${st.id}: expected exit ${st.expect.exit}, got ${r.exitCode}: ${(r.stderr || r.stdout).slice(-300)}`);
          if (st.expect.stdout && !new RegExp(st.expect.stdout, 'm').test(r.stdout)) throw new ProviderError(`Step ${st.id}: output did not match ${st.expect.stdout}: ${r.stdout.slice(-300)}`);
        }
        if (think && st.think_ms > 0) {
          await sleep(st.think_ms);
          thought += st.think_ms;
        }
      }
      d.timings['task_ms'] = now() - start;
      d.timings['think_ms'] = thought;
      d.timings['work_ms'] = d.timings['task_ms'] - thought;
      const timed = steps.filter((x) => x.inner_ms !== null);
      d.timings['transport_overhead_ms'] = Math.max(0, timed.reduce((a, x) => a + x.outer_ms - (x.inner_ms ?? 0), 0));

      // The verdict comes from files we fetch and check here. An exit code alone proves nothing.
      const wrong: string[] = [];
      for (const [path, want] of Object.entries(t.verify.files)) {
        if (sha256(await ctx.provider.download(s.handle, `${root}/${path}`)) !== want) wrong.push(path);
      }
      const rep = t.verify.report;
      const got = passedTests(rep.format, Buffer.from(await ctx.provider.download(s.handle, `${root}/${rep.path}`)).toString('utf8'));
      const need = [...rep.tests, rep.nonce_test.replace('{nonce}', env.YAASB_NONCE)];
      const missing = need.filter((n) => !got.passed.includes(n));
      Object.assign(d.verification, { files_match: wrong.length === 0, tests_passed: got.passed.length, tests_failed: got.failed.length, tests_missing: missing });
      if (wrong.length || missing.length || got.failed.length) throw new ProviderError(`Outside check failed: wrong files [${wrong.join(', ')}], missing tests [${missing.join(', ')}], failed tests [${got.failed.join(', ')}]`);
    } finally {
      if (t.teardown) await s.exec(t.teardown, 60_000, { cwd: root, env }).catch(() => undefined);
    }
    await s.readCpu();
  },
};
