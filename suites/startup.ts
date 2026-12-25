import { randomBytes } from 'node:crypto';
import { now, sleep } from '../core/clock.ts';
import { ProviderError } from '../core/errors.ts';
import { numberOption, type Suite } from './types.ts';

/** Create call to verified output of the first command, then: is the sandbox still alive a minute later? */
export const startup: Suite = {
  id: 'startup',
  describe: 'Time from the create call to verified output, and survival after 60 seconds',
  seconds: (c) => {
    const alive = numberOption(c, 'alive_check_s', 60);
    return { typical: alive + 10, max: alive + 300 };
  },
  async run(ctx) {
    const aliveS = numberOption(ctx.case, 'alive_check_s', 60);
    const d = ctx.draft;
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

    const warm = await s.exec(`echo ${token}`, 60_000);
    d.timings['warm_exec_ms'] = warm.outerMs;

    const left = aliveS * 1000 - (now() - s.createdAt);
    if (left > 0) await sleep(left);
    d.verification['alive_after_wait'] = false;
    const again = await s.exec(`echo ${token}`, 60_000);
    d.verification['alive_after_wait'] = again.stdout.trim() === token;
    if (!d.verification['alive_after_wait']) throw new ProviderError(`Sandbox did not answer after ${aliveS} s`);
    if (ctx.case.options['measure_size'] !== false) {
      await s.installProbe();
      await s.readCpu();
    }
  },
};
