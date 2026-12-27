import { randomBytes } from 'node:crypto';
import { now, sleep } from '../core/clock.ts';
import { ProviderError } from '../core/errors.ts';
import { shq } from '../core/session.ts';
import { numberOption, type Suite } from './types.ts';

/** Create call to verified output of the first command, then: is what it wrote still there a minute later? */
export const startup: Suite = {
  id: 'startup',
  describe: 'Time from the create call to verified output, and state that is still there 60 seconds later',
  seconds: (c) => {
    const wait = numberOption(c, 'state_check_s', 60);
    return { typical: wait + 10, max: wait + 300 };
  },
  async run(ctx) {
    const waitS = numberOption(ctx.case, 'state_check_s', 60);
    const { provider, caps, draft: d } = ctx;
    // We cannot see a provider's cache, so we do not claim that any start is cold.
    d.metrics['start_temperature'] = 'unknown';
    d.metrics['image_kind'] = 'stock';
    // Adapters return when the sandbox is ready. None exposes a separate "accepted" moment in a uniform way.
    d.timings['api_accepted_ms'] = null;

    const s = await ctx.open({ ttlSeconds: startup.seconds(ctx.case).max });
    const token = randomBytes(8).toString('hex');
    d.timings['first_command_sent_ms'] = now() - s.createdAt;
    const first = await s.exec(`echo ${token}`, 60_000);
    d.timings['first_output_ms'] = now() - s.createdAt;
    d.timings['first_exec_ms'] = first.outerMs;
    d.verification['first_output'] = first.exitCode === 0 && first.stdout.trim() === token;
    if (!d.verification['first_output']) throw new ProviderError(`First command returned exit ${first.exitCode} and unexpected output`);

    const file = `${s.handle.workdir}/.yaasb-state`;
    const warm = await s.exec(`echo ${token} > ${shq(file)}`, 60_000);
    d.timings['warm_exec_ms'] = warm.outerMs;

    // An idle sandbox need not stay up. Where the provider can pause, the wait is spent paused, and billed as paused.
    const left = waitS * 1000 - (now() - s.createdAt);
    const paused = left > 0 && caps.pause === 'yes' && !!provider.pause && !!provider.resume;
    d.metrics['waited'] = paused ? 'paused' : 'running';
    d.verification['state_after_wait'] = false;
    if (paused) {
      const { ref } = await s.pause();
      await sleep(left);
      await s.resume(ref);
    } else if (left > 0) await sleep(left);
    const again = await s.exec(`cat ${shq(file)}`, 60_000);
    d.verification['state_after_wait'] = again.stdout.trim() === token;
    if (!d.verification['state_after_wait']) throw new ProviderError(`State written at the start was not readable after ${waitS} s`);
    if (ctx.case.options['measure_size'] !== false) {
      await s.installProbe();
      await s.readCpu();
    }
  },
};
