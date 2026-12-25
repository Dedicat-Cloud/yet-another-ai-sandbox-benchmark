import { now, sleep } from '../core/clock.ts';
import { ProviderError, UnsupportedError } from '../core/errors.ts';
import { shq } from '../core/session.ts';
import { numberOption, type Suite } from './types.ts';

interface Check {
  files_intact: boolean;
  same_process: boolean;
  memory_intact: boolean;
  counter_increasing: boolean;
  server_answers: boolean;
  outbound_network: boolean | null;
  memory_read_ms: number | null;
}

/**
 * Pauses a sandbox that holds a live process, then checks each property on its own.
 *
 * `ok` means the provider kept what it documents: files always, and memory and processes only if it claims
 * them. The separate answers are always stored, so a restarted process shows as a failed memory check even
 * when the attempt is `ok`.
 */
export const pauseResume: Suite = {
  id: 'pause_resume',
  describe: 'Pause, wait, resume, and check what survived',
  seconds: (c) => {
    const p = numberOption(c, 'pause_s', 300);
    return { typical: p + 30, max: p + 900 };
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
  },
};
