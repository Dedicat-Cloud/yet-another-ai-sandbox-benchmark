import { now, sleep, withTimeout } from '../../core/clock.ts';
import { classify } from '../../core/errors.ts';
import type { Budget } from '../../core/budget.ts';
import type { Ledger } from '../../core/ledger.ts';
import { ownedBy } from '../../core/types.ts';
import type { Remote } from './remote.ts';
import type { HostProvider, Offer } from './types.ts';

/** Deliberately high, so that a cap in dollars is never passed because of the exchange rate. */
export const EUR_USD_CAP = 1.3;
export const toUsd = (o: Offer, amount: number, eurUsd = EUR_USD_CAP): number => (o.currency === 'EUR' ? amount * eurUsd : amount);

export interface Want {
  minMemGiB: number;
  minThreads: number;
  maxHourlyUsd: number;
  allowSetupFee: boolean;
  plan: string | null;
  location: string | null;
}

/** The cheapest server that is big enough. Unknown thread counts are allowed, because Hetzner does not list them. */
export function choose(offers: Offer[], w: Want): Offer | null {
  return offers
    .filter((o) => o.memGiB >= w.minMemGiB && (o.threads === null || o.threads >= w.minThreads) && toUsd(o, o.hourly) <= w.maxHourlyUsd && (w.allowSetupFee || o.setupFee === 0) && (!w.plan || o.plan === w.plan) && (!w.location || o.location === w.location))
    .sort((a, b) => toUsd(a, a.hourly + a.setupFee) - toUsd(b, b.hourly + b.setupFee) || a.plan.localeCompare(b.plan) || a.location.localeCompare(b.location))[0] ?? null;
}

export interface StepResult {
  step: string;
  ok: boolean;
  seconds: number;
  detail: string;
}
export interface CheckReport {
  provider: string;
  result: 'passed' | 'failed' | 'skipped';
  reason: string;
  offer: Offer | null;
  server_id: string | null;
  /** From the order to a working login. */
  ready_minutes: number | null;
  steps: StepResult[];
  /** True only after the provider itself no longer lists the server. */
  deleted: boolean | null;
  billed_hours_estimate: number | null;
  cost_estimate: { amount: number; currency: string } | null;
}

export interface CheckDeps {
  runId: string;
  name: string;
  publicKey: string;
  remote: Remote;
  ledger: Ledger;
  budget: Budget;
  want: Want;
  /** Everything must finish within this, or the server is deleted anyway. */
  maxHours: number;
  /** null checks only; otherwise the monthly price to report the benchmark with. */
  bench: { eurUsd: number } | null;
  resultsDir: string;
  harness: string;
  signal: AbortSignal;
  log: (m: string) => void;
  pollMs?: number;
}

const sq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Rents one server, checks it, and deletes it. Whatever happens after the order, the delete runs, and the
 * provider is asked whether the server is really gone.
 */
export async function checkHost(p: HostProvider, d: CheckDeps): Promise<CheckReport> {
  const poll = d.pollMs ?? 15_000;
  const log = (m: string): void => d.log(`${p.id}: ${m}`);
  const r: CheckReport = { provider: p.id, result: 'failed', reason: '', offer: null, server_id: null, ready_minutes: null, steps: [], deleted: null, billed_hours_estimate: null, cost_estimate: null };
  const skip = (reason: string): CheckReport => ({ ...r, result: 'skipped', reason });
  if (p.stub) return skip(p.billing);

  let reservation: string;
  let offer: Offer;
  try {
    const o = choose(await p.offers(), d.want);
    if (!o) return skip('No server in stock is big enough, cheap enough and free of setup fees');
    offer = r.offer = o;
    // Reserved before the order. Hours are rounded up, because that is how Hetzner bills and others may.
    reservation = d.budget.reserve(p.id, toUsd(o, o.setupFee + o.hourly * Math.ceil(d.maxHours)));
  } catch (e) {
    return { ...r, reason: classify(e).error.message };
  }
  log(`ordering ${offer.cpu}, ${offer.memGiB} GiB, ${offer.location} at ${offer.currency} ${offer.hourly} an hour`);

  const entry = { runId: d.runId, provider: p.id, kind: 'sandbox' as const, name: d.name };
  d.ledger.write('intent', entry);
  const t0 = now();
  const deadline = t0 + d.maxHours * 3_600_000;
  const left = (): number => deadline - now();
  const stop = (): void => {
    if (d.signal.aborted) throw new Error('interrupted');
    if (left() <= 0) throw new Error(`took longer than ${d.maxHours} hours`);
  };

  try {
    r.server_id = await p.order({ name: d.name, offer, publicKey: d.publicKey });
    d.ledger.write('created', { ...entry, id: r.server_id });
    log(`ordered ${r.server_id}. Waiting for it`);

    let ip = '';
    let users: string[] = [];
    let errors = 0;
    for (;;) {
      stop();
      try {
        const s = await p.get(r.server_id);
        errors = 0;
        if (s.status === 'failed') throw new Fatal(`the provider reports ${s.detail}`);
        if (s.status === 'ready' && s.ip) {
          ip = s.ip;
          users = s.user ? [s.user] : ['ubuntu', 'root'];
          break;
        }
      } catch (e) {
        // One bad answer must not throw away a server that is on its way.
        if (e instanceof Fatal || ++errors >= 10) throw e;
      }
      await sleep(poll);
    }
    let user: string | null = null;
    while (!user) {
      stop();
      user = await d.remote.reachable(ip, users);
      if (!user) await sleep(poll);
    }
    r.ready_minutes = (now() - t0) / 60_000;
    log(`ready after ${r.ready_minutes.toFixed(1)} minutes`);

    const step = async (name: string, minutes: number, fn: (ms: number) => Promise<{ code: number; tail: string }>): Promise<void> => {
      stop();
      const s0 = now();
      const x = await fn(Math.min(minutes * 60_000, left()));
      const ok = x.code === 0;
      r.steps.push({ step: name, ok, seconds: Math.round((now() - s0) / 1000), detail: x.tail.trim().split('\n').slice(ok ? -1 : -15).join('\n') });
      log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
      if (!ok) throw new Error(`${name} failed`);
    };
    const as = user;
    // A minimal image may not have sudo, and root does not need it.
    const sudo = user === 'root' ? '' : 'sudo -H ';
    const inBench = (cmd: string): string => `cd ~/bench && ${sudo}bash -c ${sq(cmd)}`;
    await step('KVM is available', 2, (ms) => d.remote.run(ip, as, `${sudo}sh -c 'modprobe kvm_intel 2>/dev/null || modprobe kvm_amd 2>/dev/null; test -c /dev/kvm' && echo /dev/kvm is there`, ms));
    await step('copy the benchmark', 5, () => d.remote.sendRepo(ip, as));
    await step('install tools', 20, (ms) => d.remote.run(ip, as, inBench('bash metal/remote-setup.sh'), ms));
    await step('set up Firecracker and the guest image', 20, (ms) => d.remote.run(ip, as, inBench('pnpm metal setup'), ms));
    await step('microVM conformance test', 15, (ms) => d.remote.run(ip, as, inBench('pnpm metal conform'), ms));
    if (d.bench) {
      const monthly = (toUsd(offer, offer.hourly, d.bench.eurUsd) * 730).toFixed(2);
      await step('fast benchmark', 40, (ms) => d.remote.run(ip, as, inBench(`export YAASB_HARNESS=${sq(d.harness)}; pnpm metal run --fast --server-monthly ${monthly} && for r in results/metal/[0-9]*; do pnpm metal report $(basename $r); done`), ms));
      await step('copy the results back', 5, () => d.remote.fetchResults(ip, as, d.resultsDir));
    }
    r.result = 'passed';
  } catch (e) {
    r.reason = classify(e).error.message;
    log(`stopped: ${r.reason}`);
  } finally {
    await remove(p, d, r, log, poll);
    const hours = r.server_id ? Math.max(1, Math.ceil((now() - t0) / 3_600_000)) : 0;
    r.billed_hours_estimate = hours;
    r.cost_estimate = { amount: hours ? offer.setupFee + offer.hourly * hours : 0, currency: offer.currency };
    // A server that may still exist keeps its whole reservation.
    d.budget.settle(reservation, r.deleted ? toUsd(offer, r.cost_estimate.amount) : null);
  }
  return r;
}

class Fatal extends Error {}

/** Keeps trying for several minutes. This is the step that stops the bill. */
async function remove(p: HostProvider, d: CheckDeps, r: CheckReport, log: (m: string) => void, poll: number): Promise<void> {
  r.deleted = false;
  let last = '';
  for (let i = 0; i < 20 && !r.deleted; i++) {
    if (i > 0) await sleep(poll);
    try {
      // The list also finds a server whose order answer got lost.
      const mine = (await withTimeout(p.listOwned(d.runId), 60_000, 'list servers')).filter((x) => x.name === d.name && ownedBy(d.runId, x.name));
      const ids = new Set([...(r.server_id && i === 0 ? [r.server_id] : []), ...mine.map((x) => x.id)]);
      for (const id of ids) await withTimeout(p.destroy({ id, name: d.name }), 60_000, 'delete server');
      r.server_id ??= mine[0]?.id ?? null;
      // Ask again after deleting. Only an empty list counts.
      const gone = !(await withTimeout(p.listOwned(d.runId), 60_000, 'list servers')).some((x) => x.name === d.name);
      // An order whose answer got lost may take a moment to show up, so look three times.
      r.deleted = gone && (r.server_id !== null || i >= 2);
    } catch (e) {
      last = classify(e).error.message;
      log(`delete attempt ${i + 1}: ${last}`);
    }
  }
  if (r.deleted) {
    // With no ID, an order might still turn up. The entry stays open so that hosts-reap looks again.
    if (r.server_id) d.ledger.write('destroyed', { runId: d.runId, provider: p.id, kind: 'sandbox', name: d.name, id: r.server_id });
    log('server is gone');
  } else {
    r.result = 'failed';
    r.reason = `SERVER MAY STILL BE BILLING: ${r.server_id ?? d.name}. ${last} Run "pnpm metal hosts-reap" or delete it in the provider's panel`;
  }
  await p.deleteKey(d.name).catch((e: unknown) => log(`could not delete the SSH key ${d.name}: ${classify(e).error.message}`));
}
