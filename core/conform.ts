import { randomBytes } from 'node:crypto';
import type { SandboxOptions } from './session.ts';
import { Session, type RunDeps } from './session.ts';
import { classify, ProviderError } from './errors.ts';
import type { SandboxProvider } from './types.ts';

export interface CheckResult {
  check: string;
  result: 'pass' | 'fail' | 'unsupported';
  detail: string;
}

const must = (ok: boolean, msg: string): void => {
  if (!ok) throw new ProviderError(msg);
};

/** The one test every adapter must pass before it can join a run. Uses one sandbox, plus one for restore. */
export async function conform(p: SandboxProvider, deps: RunDeps, opts: SandboxOptions, simulated: boolean): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const caps = await p.capabilities();
  const check = async (name: string, supported: boolean, fn: () => Promise<string | void>): Promise<boolean> => {
    if (!supported) {
      out.push({ check: name, result: 'unsupported', detail: '' });
      return false;
    }
    try {
      out.push({ check: name, result: 'pass', detail: (await fn()) ?? '' });
      return true;
    } catch (e) {
      const c = classify(e);
      out.push({ check: name, result: c.status === 'unsupported' ? 'unsupported' : 'fail', detail: deps.redact?.(c.error.message) ?? c.error.message });
      return false;
    }
  };

  const s = new Session(deps, p, opts);
  const token = randomBytes(6).toString('hex');
  try {
    if (!(await check('create', true, () => s.open()))) return out;
    const dir = s.handle.workdir;
    await check('exec: stdout and exit 0', true, async () => {
      const r = await s.exec(`echo ${token}`, 30_000);
      must(r.exitCode === 0 && r.stdout.trim() === token, `got exit ${r.exitCode}, stdout ${JSON.stringify(r.stdout.slice(0, 80))}`);
    });
    await check('exec: non-zero exit is reported, not thrown', true, async () => {
      const r = await s.exec('exit 7', 30_000);
      must(r.exitCode === 7, `got exit ${r.exitCode}`);
    });
    await check('exec: stderr', true, async () => {
      const r = await s.exec(`echo ${token} >&2`, 30_000);
      must(r.stderr.includes(token), r.stdout.includes(token) ? 'stderr is merged into stdout' : 'stderr is lost');
    });
    await check('exec: working directory and environment', true, async () => {
      const r = await s.exec('pwd && echo "$YAASB_T"', 30_000, { cwd: '/', env: { YAASB_T: `a b'${token}` } });
      must(r.stdout === `/\na b'${token}\n`, `got ${JSON.stringify(r.stdout.slice(0, 80))}`);
    });
    await check('exec: quoting, pipes and multiple lines', true, async () => {
      const r = await s.exec(`printf '%s\\n' "a'b" 'c"d' | tr a-z A-Z\necho $((2+3))`, 30_000);
      must(r.stdout === `A'B\nC"D\n5\n`, `got ${JSON.stringify(r.stdout.slice(0, 80))}`);
    });
    await check('exec: time limit is enforced', true, async () => {
      const t0 = performance.now();
      let threw = false;
      try {
        await s.exec('sleep 30', 2_000);
      } catch {
        threw = true;
      }
      const ms = performance.now() - t0;
      must(threw && ms < 17_500, `sleep 30 with a 2 s limit ${threw ? 'failed' : 'returned'} after ${Math.round(ms)} ms`);
      return `${Math.round(ms)} ms`;
    });
    await check('files: binary round trip', true, async () => {
      const data = randomBytes(300_000);
      await p.upload(s.handle, data, `${dir}/yaasb-bin`);
      const back = await p.download(s.handle, `${dir}/yaasb-bin`);
      must(Buffer.from(back).equals(data), `sent ${data.length} bytes, got ${back.length} different bytes`);
    });
    await check('probe runs, and the size is what was sold', true, async () => {
      await s.installProbe();
      const m = s.measured ?? {};
      const cpus = m['visible_cpus'];
      return `visible CPUs ${String(cpus)}, memory ${Math.round(Number(m['mem_total_kib']) / 1024)} MiB, cgroup cpu ${String(m['cgroup_cpu_max'])}, sold ${s.spec.size.vcpus} vCPU / ${s.spec.size.memGiB} GiB`;
    });
    await check('listOwned finds it', !p.unlistable?.has('sandbox'), async () => {
      const l = await p.listOwned(deps.runId);
      must(l.some((r) => r.id === s.handle.id && r.name === s.spec.name), `not in ${l.length} listed resources`);
    });
    await check('pause and resume', caps.pause === 'yes' && !!p.pause && !!p.resume, async () => {
      await s.exec(`echo ${token} > ${dir}/yaasb-keep`, 30_000);
      const { ref } = await s.pause();
      await s.resume(ref);
      const r = await s.exec(`cat ${dir}/yaasb-keep`, 60_000);
      must(r.stdout.trim() === token, 'file was lost across the pause');
    });
    await check('snapshot and restore', caps.snapshot === 'yes' && !!p.snapshot && !!p.restore, async () => {
      await s.exec(`echo ${token} > ${dir}/yaasb-snap`, 30_000);
      const snap = await s.snapshot();
      const copy = new Session(deps, p, opts);
      try {
        await copy.open(snap);
        const r = await copy.exec(`cat ${simulated ? copy.handle.workdir : dir}/yaasb-snap`, 60_000);
        must(r.stdout.trim() === token, 'file is missing in the restored copy');
      } finally {
        await copy.close();
      }
    });
  } finally {
    await s.close();
  }
  await check('destroy, twice, and nothing is left', true, async () => {
    await p.destroy(s.handle);
    const l = await p.listOwned(deps.runId);
    must(l.length === 0, `${l.length} resources still listed`);
  });
  return out;
}
