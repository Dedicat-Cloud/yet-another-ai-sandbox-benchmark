import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse } from 'yaml';
import type { Size, Usage } from './types.ts';

export interface Price {
  model: 'resource' | 'bundle';
  rates?: { vcpu_hour?: number; core_hour?: number; gib_hour: number; disk_gib_hour: number | null };
  vcpu_per_core?: number;
  bundles?: { vcpus: number; mem_gib: number; disk_gib: number; usd_hour: number }[];
  cpu_basis: 'allocated' | 'active';
  increment_s: number;
  memory_increment_s?: number;
  minimum_s: number;
  per_creation_usd: number;
  paused: { compute: boolean; disk: boolean };
  disk_included_gib: number;
  snapshot_gib_month: number | null;
  egress_gib: number | null;
  plan: { name: string; usd_month: number; note?: string };
  unverified: string[];
  note?: string;
  sources: string[];
}

export interface PriceBook {
  file: string;
  checked: string;
  currency: 'USD';
  providers: Record<string, Price>;
}

export interface Cost {
  usd: number;
  /** `upper_bound`: CPU is billed on active time but we could not measure it, so full use is assumed. */
  basis: 'measured' | 'upper_bound';
  /** Charges we know exist or may exist but could not price. */
  gaps: string[];
}

export function loadPriceBook(path: string): PriceBook {
  const p = parse(readFileSync(path, 'utf8')) as Omit<PriceBook, 'file'>;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.checked)) throw new Error(`${path}: "checked" must be YYYY-MM-DD`);
  if (p.currency !== 'USD') throw new Error(`${path}: only USD is supported`);
  for (const [id, x] of Object.entries(p.providers)) {
    if (!x.sources?.length) throw new Error(`${path}: ${id} has no source URL`);
    if (!(x.increment_s > 0)) throw new Error(`${path}: ${id} needs increment_s > 0`);
    if (x.model === 'resource' ? !x.rates : !x.bundles?.length) throw new Error(`${path}: ${id} has no rates`);
  }
  return { ...p, file: basename(path) };
}

export function latestPriceBook(dir: string): PriceBook {
  const f = readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.yaml$/.test(n)).sort().at(-1);
  if (!f) throw new Error(`No price file in ${dir}`);
  return loadPriceBook(join(dir, f));
}

export const MAX_PRICE_AGE_DAYS = 30;
export function priceAgeDays(book: PriceBook, at = new Date()): number {
  return Math.floor((at.getTime() - Date.parse(`${book.checked}T00:00:00Z`)) / 86_400_000);
}

const roundUp = (s: number, inc: number): number => {
  const n = s / inc;
  // Guards against 60.00000000001 rounding up a whole increment.
  const r = Math.round(n);
  return (Math.abs(n - r) < 1e-6 ? r : Math.ceil(n)) * inc;
};

export function bundleFor(p: Price, size: Size): { vcpus: number; mem_gib: number; disk_gib: number; usd_hour: number } {
  const b = [...(p.bundles ?? [])].sort((x, y) => x.usd_hour - y.usd_hour).find((x) => x.vcpus >= size.vcpus && x.mem_gib >= size.memGiB);
  if (!b) throw new Error(`No machine size covers ${size.vcpus} vCPU / ${size.memGiB} GiB`);
  return b;
}

/** Cost from raw usage and a price entry. Contains no prices of its own. */
export function costOf(p: Price, u: Usage): Cost {
  const gaps: string[] = [];
  let usd = u.creations * p.per_creation_usd;
  let basis: Cost['basis'] = 'measured';
  const cpuRate = p.rates ? (p.rates.vcpu_hour ?? (p.rates.core_hour ?? 0) / (p.vcpu_per_core ?? 1)) : 0;

  let runningS = 0;
  let memS = 0;
  let diskS = 0;
  for (const seg of u.segments) {
    const s = seg.ms / 1000;
    const running = seg.state === 'running';
    if (running || p.paused.compute) {
      // Each start is billed on its own, so rounding and minimums apply per segment.
      runningS += Math.max(roundUp(s, p.increment_s), p.minimum_s);
      memS += Math.max(roundUp(s, p.memory_increment_s ?? p.increment_s), p.minimum_s);
    }
    if (running || p.paused.disk) diskS += roundUp(s, p.increment_s);
  }

  if (p.model === 'bundle') {
    usd += (bundleFor(p, u.size).usd_hour * runningS) / 3600;
  } else if (p.rates) {
    let cpuS = runningS * u.size.vcpus;
    if (p.cpu_basis === 'active') {
      if (u.cpuActiveMs === null) basis = 'upper_bound';
      else cpuS = Math.min(cpuS, roundUp(u.cpuActiveMs / 1000, p.increment_s));
    }
    usd += (cpuS * cpuRate + memS * u.size.memGiB * p.rates.gib_hour) / 3600;
    const extraDisk = Math.max(0, (u.size.diskGiB ?? 0) - p.disk_included_gib);
    if (u.size.diskGiB === null && p.rates.disk_gib_hour !== 0) gaps.push('disk size unknown');
    else if (extraDisk > 0 && p.rates.disk_gib_hour === null) gaps.push('disk rate not published');
    else usd += (extraDisk * (p.rates.disk_gib_hour ?? 0) * diskS) / 3600;
  }
  if (u.egressGiB === null) gaps.push('egress not measured');
  else if (u.egressGiB > 0 && p.egress_gib === null) gaps.push('egress rate not published');
  else usd += u.egressGiB * (p.egress_gib ?? 0);
  return { usd, basis, gaps };
}

/** The most a sandbox can cost if it runs flat out until its auto-stop. */
export function worstCase(p: Price, size: Size, seconds: number, creations = 1): number {
  return costOf(p, { segments: Array.from({ length: creations }, () => ({ state: 'running' as const, ms: seconds * 1000 })), size, cpuActiveMs: null, creations, egressGiB: 0 }).usd;
}
