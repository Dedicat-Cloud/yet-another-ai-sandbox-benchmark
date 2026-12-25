import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../core/errors.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
export const sha256 = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex');

export interface Expect {
  exit: number;
  /** Regular expression that stdout must match. */
  stdout?: string;
}
export type Step =
  | { id: string; tool: 'shell'; cmd: string; cwd?: string; timeout_s: number; think_ms: number; expect: Expect }
  | { id: string; tool: 'edit'; path: string; old: string; new: string; think_ms: number };

export interface Trace {
  id: string;
  version: string;
  description: string;
  repo: string;
  /** The fixture repo's commit. Built from fixtures/repos with fixed dates, so it is always the same. */
  commit: string;
  mirror: string[];
  requires: { name: string; check: string; apt: string[]; dnf: string[] }[];
  steps: Step[];
  teardown: string | null;
  verify: { files: Record<string, string>; report: { path: string; format: 'tap' | 'junit'; tests: string[]; nonce_test: string } };
}

export function loadTrace(name: string): Trace {
  if (!/^[a-z0-9-]+$/.test(name)) throw new HarnessError(`Bad trace name: ${name}`);
  return JSON.parse(readFileSync(join(FIXTURES, 'traces', `${name}.json`), 'utf8')) as Trace;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  });

async function mirrorFile(cacheDir: string, name: string): Promise<string> {
  const m = (JSON.parse(readFileSync(join(FIXTURES, 'mirror.json'), 'utf8')) as Record<string, { url: string; sha256: string }>)[name];
  if (!m) throw new HarnessError(`${name} is not in fixtures/mirror.json`);
  const path = join(cacheDir, 'mirror', name);
  if (!existsSync(path) || sha256(readFileSync(path)) !== m.sha256) {
    const r = await fetch(m.url);
    if (!r.ok) throw new HarnessError(`Could not download ${m.url}: HTTP ${r.status}`);
    const b = new Uint8Array(await r.arrayBuffer());
    if (sha256(b) !== m.sha256) throw new HarnessError(`${name} does not match its pinned checksum`);
    mkdirSync(join(cacheDir, 'mirror'), { recursive: true });
    writeFileSync(path, b);
  }
  return path;
}

const building = new Map<string, Promise<Uint8Array>>();

/** One archive with the repo as a git bundle and its packages, so the sandbox needs no registry. */
export function workspace(t: Trace, cacheDir: string): Promise<Uint8Array> {
  const key = `${cacheDir}/${t.id}`;
  let p = building.get(key);
  if (!p) {
    p = build(t, cacheDir);
    building.set(key, p);
    // A failed download should not poison the rest of the run.
    p.catch(() => building.delete(key));
  }
  return p;
}

async function build(t: Trace, cacheDir: string): Promise<Uint8Array> {
  mkdirSync(cacheDir, { recursive: true });
  const dir = mkdtempSync(join(cacheDir, 'build-'));
  try {
    const repo = join(dir, 'repo');
    cpSync(join(FIXTURES, 'repos', t.repo), repo, { recursive: true, filter: (s) => !/(node_modules|dist|\.venv|__pycache__|pgdata)$/.test(s) });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'fixture');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    if (head !== t.commit) throw new HarnessError(`Fixture ${t.repo} is commit ${head}, but trace ${t.id} pins ${t.commit}`);
    const out = join(dir, 'out');
    mkdirSync(join(out, 'mirror'), { recursive: true });
    git(repo, 'bundle', 'create', '-q', join(out, 'repo.bundle'), 'main');
    for (const m of t.mirror) cpSync(await mirrorFile(cacheDir, m), join(out, 'mirror', m));
    execFileSync('tar', ['-czf', join(dir, 'w.tgz'), '-C', out, '.']);
    const final = join(cacheDir, `${t.id}.tgz`);
    renameSync(join(dir, 'w.tgz'), final);
    return readFileSync(final);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Reads test names that passed from a TAP or JUnit report. Runs on the controller, never in the sandbox. */
export function passedTests(format: 'tap' | 'junit', text: string): { passed: string[]; failed: string[] } {
  const passed: string[] = [];
  const failed: string[] = [];
  if (format === 'tap') {
    for (const m of text.matchAll(/^(not )?ok \d+ - (.*)$/gm)) (m[1] ? failed : passed).push((m[2] as string).trim());
  } else {
    for (const m of text.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const name = /\bname="([^"]*)"/.exec(m[1] as string)?.[1] ?? '';
      (/<(failure|error|skipped)\b/.test(m[3] ?? '') ? failed : passed).push(name);
    }
  }
  return { passed, failed };
}
