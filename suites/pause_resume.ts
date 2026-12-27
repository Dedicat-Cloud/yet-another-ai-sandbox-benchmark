import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { now, sleep } from '../core/clock.ts';
import { ProviderError, UnsupportedError } from '../core/errors.ts';
import { shq, type Session, type TimedExec } from '../core/session.ts';
import { setup } from './agent_task.ts';
import { loadTrace } from './fixtures.ts';
import { numberOption, type AttemptContext, type Suite } from './types.ts';

interface Check {
  files_intact: boolean;
  same_process: boolean;
  memory_intact: boolean;
  counter_increasing: boolean;
  server_answers: boolean;
  outbound_network: boolean | null;
  memory_read_ms: number | null;
}

const HERE = import.meta.dirname;
const PSQL = `psql -X -q -t -A -h 127.0.0.1 -p "$PGPORT" -U yaasb -d yaasb`;

/**
 * Starts Postgres in the sandbox, and a psql client that keeps one TCP connection to it open.
 * Returns a function that runs a command next to them. The install is not timed, but its cost is counted.
 *
 * shortcut: the connection is loopback, inside the sandbox, so it says nothing about a connection to a
 * database outside it. Testing that needs a database every sandbox can reach, and a way to give it the address.
 */
async function holdPostgres(ctx: AttemptContext, s: Session): Promise<(cmd: string) => Promise<TimedExec>> {
  // The same server, started the same way, as agent task 2.
  await setup(ctx, s, loadTrace('python-postgres-transfers').requires.filter((r) => r.name.startsWith('postgresql')));
  const dir = `${s.handle.workdir}/pg`;
  await ctx.provider.upload(s.handle, readFileSync(join(HERE, '..', 'fixtures', 'repos', 'python-app', 'ops', 'pg.sh')), `${dir}/ops/pg.sh`);
  await ctx.provider.upload(s.handle, readFileSync(join(HERE, 'pg_hold.sh')), `${dir}/hold.sh`);
  const env = { PGPORT: String(20_000 + (randomBytes(2).readUInt16BE() % 20_000)) };
  const run = (cmd: string): Promise<TimedExec> => s.exec(cmd, 120_000, { cwd: dir, env });
  const up = await run('sh ops/pg.sh start && sh hold.sh start');
  if (up.exitCode !== 0) throw new ProviderError(`Postgres did not start: ${(up.stderr || up.stdout).slice(-300)}`);
  return run;
}

/** One statement on the held connection: the server process that answered, and psql's own timing of it. */
async function heldQuery(run: (cmd: string) => Promise<TimedExec>): Promise<{ clientAlive: boolean; backend: number | null; ms: number | null }> {
  const out = (await run('sh hold.sh query')).stdout;
  const backend = /^(\d+)$/m.exec(out);
  const time = /^Time: ([\d.]+) ms/m.exec(out);
  const ok = backend !== null && time !== null;
  return { clientAlive: !out.includes('client-gone'), backend: ok ? Number(backend[1]) : null, ms: ok ? Number(time[1]) : null };
}

/**
 * Pauses a sandbox that holds a live process, then checks each property on its own.
 *
 * `ok` means the provider kept what it documents: files always, and memory and processes only if it claims
 * them. The separate answers are always stored, so a restarted process shows as a failed memory check even
 * when the attempt is `ok`.
 *
 * With `postgres: true` a client also holds a database connection across the pause, and the first statement on
 * it after the resume is timed. A lost connection is recorded, not failed: no vendor documents connections.
 */
export const pauseResume: Suite = {
  id: 'pause_resume',
  describe: 'Pause, wait, resume, and check what survived',
  seconds: (c) => {
    const p = numberOption(c, 'pause_s', 300);
    const install = c.options['postgres'] === true ? 600 : 0;
    return { typical: p + 30 + install / 10, max: p + 900 + install };
  },
  async run(ctx) {
    const { provider, caps, draft: d } = ctx;
    if (caps.pause !== 'yes' || !provider.pause || !provider.resume) throw new UnsupportedError(`${provider.id} documents no pause`);
    const pauseS = numberOption(ctx.case, 'pause_s', 300);
    const memMb = numberOption(ctx.case, 'mem_mb', 64);
    d.metrics['pause_s'] = pauseS;
    d.metrics['mem_mb'] = memMb;
    d.metrics['memory_documented'] = caps.pausePreservesMemory;

    const s = await ctx.open({ ttlSeconds: pauseResume.seconds(ctx.case).max });
    await s.installProbe();
    const dir = `${s.handle.workdir}/survive`;
    const start = await s.exec(`${shq(s.probePath)} survive start -dir ${shq(dir)} -mem-mb ${memMb}`, 180_000);
    if (start.exitCode !== 0) throw new ProviderError(`Survival process did not start: ${start.stderr.slice(0, 300)}`);
    // The simulator must not touch the network. Live runs dial a host and send nothing.
    const net = ctx.simulated ? '' : ' -net registry.npmjs.org:443';
    const check = async (): Promise<Check> => {
      const r = await s.exec(`${shq(s.probePath)} survive check -dir ${shq(dir)}${net}`, 700_000);
      if (r.exitCode !== 0) throw new ProviderError(`Survival check did not run: ${r.stderr.slice(0, 300)}`);
      return JSON.parse(r.stdout) as Check;
    };
    const pg = ctx.case.options['postgres'] === true ? await holdPostgres(ctx, s) : null;
    try {
      const pgBefore = pg ? await heldQuery(pg) : null;
      if (pgBefore && pgBefore.backend === null) throw new ProviderError('The Postgres connection did not answer before the pause');
      if (pgBefore) d.timings['pg_query_before_ms'] = pgBefore.ms;
      const before = await check();
      if (!before.same_process || !before.memory_intact || !before.counter_increasing || !before.files_intact) throw new ProviderError(`Survival process was unhealthy before the pause: ${JSON.stringify(before)}`);
      d.metrics['memory_read_before_ms'] = before.memory_read_ms;

      const { ref, ms } = await s.pause();
      d.timings['pause_ms'] = ms;
      await sleep(pauseS * 1000);
      const t0 = now();
      d.timings['resume_api_ms'] = await s.resume(ref);
      const hello = await s.exec('echo resumed', 120_000);
      d.timings['resume_first_output_ms'] = now() - t0;
      if (hello.stdout.trim() !== 'resumed') throw new ProviderError('First command after resume returned unexpected output');

      if (pg) {
        const q = await heldQuery(pg);
        const kept = q.backend !== null && q.backend === pgBefore?.backend;
        // A client process can outlive its connection, so the two are stored apart.
        Object.assign(d.verification, { pg_client_alive: q.clientAlive, pg_connection_kept: kept });
        d.timings['pg_first_query_ms'] = kept ? q.ms : null;
        if (!kept) {
          const r = await pg(`${PSQL} -c 'select 1'`);
          d.verification['pg_server_answers'] = r.exitCode === 0 && r.stdout.trim() === '1';
          d.timings['pg_reconnect_ms'] = d.verification['pg_server_answers'] ? (r.innerMs ?? r.outerMs) : null;
        }
      }
      const after = await check();
      // A full read of the restored memory. Lazy restores look fast until this point.
      d.timings['memory_read_after_ms'] = after.memory_read_ms;
      Object.assign(d.verification, {
        files_intact: after.files_intact, same_process: after.same_process, memory_intact: after.same_process && after.memory_intact,
        counter_increasing: after.counter_increasing, server_answers: after.server_answers, outbound_network: after.outbound_network,
      });
      await s.readCpu();
      if (!after.files_intact) throw new ProviderError('Files changed or disappeared across the pause');
      if (caps.pausePreservesMemory === 'yes' && !(after.same_process && after.memory_intact && after.counter_increasing)) {
        throw new ProviderError('Memory is documented to survive a pause, but the process was restarted or its memory changed');
      }
    } finally {
      // As root, Postgres runs under su and loses the marker the simulator ends processes by. Stop it by hand.
      if (pg) await pg('sh ops/pg.sh stop').catch(() => undefined);
    }
  },
};
