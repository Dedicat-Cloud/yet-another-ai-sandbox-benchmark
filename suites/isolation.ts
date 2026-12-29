import { randomBytes } from 'node:crypto';
import { now, sleep } from '../core/clock.ts';
import { HarnessError, ProviderError } from '../core/errors.ts';
import { shq, type Session } from '../core/session.ts';
import type { Suite } from './types.ts';

const TTL_S = 600;
const LIST_WAIT_MS = 60_000;

/**
 * Leaves a file, a process and an open port in one sandbox. Looks for them from a second sandbox while the
 * first one runs, and from a new one after it is deleted. All three are ours: this never looks for other tenants.
 *
 * A file or process seen from another sandbox, or anything left after the delete, is a failure. A port that a
 * neighbor can reach is recorded, not failed: some vendors give one account's sandboxes a shared network on purpose.
 */
export const isolation: Suite = {
  id: 'isolation',
  describe: 'Check that a sandbox is hidden from its neighbor, and that nothing is left after it is deleted',
  seconds: () => ({ typical: 60, max: 3 * TTL_S }),
  async run(ctx) {
    const { provider, draft: d } = ctx;
    const token = randomBytes(16).toString('hex');
    const mark = `yaasb-mark-${token}`;

    const a = await ctx.open({ ttlSeconds: TTL_S });
    await a.installProbe();
    // The simulator shares this machine's folders, so there the file goes only where its cleanup reaches.
    const dirs = ctx.simulated ? [a.handle.workdir] : [...new Set([a.handle.workdir, '/tmp', '/var/tmp', '/dev/shm'])];
    // Not named like the process mark: these paths are in the arguments of the search itself.
    const files = dirs.map((x) => `${x}/yaasb-file-${token}`);
    const wrote = await a.exec(`for f in ${files.map(shq).join(' ')}; do echo x 2>/dev/null > "$f"; done; [ -e ${shq(files[0] as string)} ]`, 30_000);
    if (wrote.exitCode !== 0) throw new ProviderError(`Could not write the marker file: ${wrote.stderr.slice(0, 300)}`);
    const started = await a.exec(`${shq(a.probePath)} listen ${mark}`, 30_000);
    if (started.exitCode !== 0) throw new ProviderError(`The marker process did not start: ${started.stderr.slice(0, 300)}`);

    const ask = async (s: Session, addrs: string[]): Promise<string[]> => {
      if (addrs.length === 0) return [];
      const r = await s.exec(`${shq(s.probePath)} ask ${token} ${addrs.map(shq).join(' ')}`, 120_000);
      if (r.exitCode !== 0) throw new ProviderError(`The port check did not run: ${r.stderr.slice(0, 300)}`);
      return JSON.parse(r.stdout) as string[];
    };
    const look = async (s: Session, addrs: string[]) => {
      // [-] keeps the search from finding its own command line.
      const r = await s.exec(`for f in ${files.map(shq).join(' ')}; do [ -e "$f" ] && echo file; done; cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -q 'yaasb-mark[-]${token}' && echo process; echo done`, 60_000);
      const seen = r.stdout.trim().split(/\s+/);
      if (!seen.includes('done')) throw new ProviderError(`The search did not run: ${r.stderr.slice(0, 300)}`);
      return { file: seen.includes('file'), process: seen.includes('process'), ports: await ask(s, addrs) };
    };

    // The same search must find all three from inside, or finding nothing elsewhere would prove nothing.
    const own = await look(a, JSON.parse(started.stdout) as string[]);
    if (!own.file || !own.process || own.ports.length === 0) throw new HarnessError(`The markers were not visible in their own sandbox: ${JSON.stringify(own)}`);
    d.metrics['addresses'] = own.ports.length;

    const b = await ctx.open({ ttlSeconds: TTL_S });
    await b.installProbe();
    const near = await look(b, own.ports);
    Object.assign(d.verification, { files_private: !near.file, processes_private: !near.process, network_private: near.ports.length === 0 });
    await a.readCpu();
    await b.close();

    await a.close();
    if (a.timings['destroy_ms'] === undefined) throw new ProviderError('The sandbox could not be deleted');
    if (provider.unlistable?.has('sandbox')) d.verification['delisted'] = null;
    else {
      const t0 = now();
      const isListed = async (): Promise<boolean> => (await provider.listOwned(a.spec.runId)).some((r) => r.name === a.spec.name);
      let listed = await isListed();
      while (listed && now() - t0 < LIST_WAIT_MS) {
        await sleep(1000);
        listed = await isListed();
      }
      d.verification['delisted'] = !listed;
      d.timings['delisted_ms'] = listed ? null : now() - t0;
    }

    const c = await ctx.open({ ttlSeconds: TTL_S });
    await c.installProbe();
    const after = await look(c, own.ports);
    Object.assign(d.verification, { files_cleared: !after.file, processes_cleared: !after.process, ports_closed: after.ports.length === 0 });
    // The simulator must not touch the network. Live runs dial a host and send nothing.
    d.verification['outbound_open'] = null;
    if (!ctx.simulated) {
      const r = await c.exec(`${shq(c.probePath)} survive check -dir ${shq(`${c.handle.workdir}/none`)} -net registry.npmjs.org:443`, 60_000);
      if (r.exitCode !== 0) throw new ProviderError(`The outbound check did not run: ${r.stderr.slice(0, 300)}`);
      d.verification['outbound_open'] = (JSON.parse(r.stdout) as { outbound_network: boolean }).outbound_network;
    }

    const bad = ['files_private', 'processes_private', 'delisted', 'files_cleared', 'processes_cleared', 'ports_closed'].filter((k) => d.verification[k] === false);
    if (bad.length) throw new ProviderError(`Not isolated or not cleaned up: ${bad.join(', ')}`);
  },
};
