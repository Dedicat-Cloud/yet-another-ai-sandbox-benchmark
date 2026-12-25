import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { now } from '../core/clock.ts';
import { HarnessError, ProviderError, SkipError } from '../core/errors.ts';
import { sha256 } from './fixtures.ts';
import type { Suite } from './types.ts';

export const YABS_DIR = join(import.meta.dirname, '..', 'fixtures', 'yabs');

/** Hardware baseline that hosting buyers know. It never feeds the headline metric. */
export const makeYabs = (dir: string): Suite => ({
  id: 'yabs',
  describe: 'YABS hardware baseline from a pinned, checksummed copy',
  seconds: () => ({ typical: 480, max: 1800 }),
  async run(ctx) {
    const script = join(dir, 'yabs.sh');
    const lock = join(dir, 'LOCK.json');
    if (!existsSync(script) || !existsSync(lock)) throw new SkipError('YABS is not vendored yet; see fixtures/yabs/README.md');
    const pin = JSON.parse(readFileSync(lock, 'utf8')) as { commit: string; sha256: string };
    const body = readFileSync(script);
    if (sha256(body) !== pin.sha256) throw new HarnessError('fixtures/yabs/yabs.sh does not match LOCK.json');

    const o = ctx.case.options;
    const flags = ['-n', ...(o['geekbench'] === true ? [] : ['-g']), ...(o['iperf'] === true ? ['-r'] : ['-i']), ...(o['fio'] === false ? ['-f'] : [])];
    const d = ctx.draft;
    d.metrics['yabs_commit'] = pin.commit;
    d.metrics['flags'] = flags;

    const s = await ctx.open({ ttlSeconds: 1800 });
    await s.installProbe();
    const wd = s.handle.workdir;
    await ctx.provider.upload(s.handle, body, `${wd}/yabs.sh`);
    // Some providers cap one command at 10 minutes, so run it in the background and poll.
    await s.exec('nohup sh -c "bash yabs.sh $YFLAGS -w yabs.json > yabs.log 2>&1; echo \\$? > yabs.exit" >/dev/null 2>&1 &', 30_000, { env: { YFLAGS: flags.join(' ') } });
    const t0 = now();
    for (;;) {
      const r = await s.exec('sleep 5; cat yabs.exit 2>/dev/null || true', 60_000);
      if (r.stdout.trim() !== '') {
        d.metrics['exit_code'] = Number(r.stdout.trim());
        break;
      }
      if (now() - t0 > 1_600_000) throw new ProviderError('YABS did not finish in 27 minutes');
    }
    d.timings['yabs_ms'] = now() - t0;
    let result: unknown;
    try {
      result = JSON.parse(Buffer.from(await ctx.provider.download(s.handle, `${wd}/yabs.json`)).toString('utf8'));
    } catch (e) {
      throw new ProviderError(`YABS left no readable JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (typeof result !== 'object' || result === null) throw new ProviderError('YABS JSON is not an object');
    d.metrics['yabs'] = result;
    // What actually ran, because parts can fail on small or restricted sandboxes.
    d.verification['parts_with_results'] = ['fio', 'iperf', 'geekbench'].filter((k) => {
      const v = (result as Record<string, unknown>)[k];
      return Array.isArray(v) && v.length > 0;
    });
    await s.readCpu();
  },
});
export const yabs = makeYabs(YABS_DIR);
