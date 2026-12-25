import { spawn } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export interface RunResult {
  code: number;
  /** The last part of the output. */
  tail: string;
}
/** What the check does on a rented server. Tests swap this out. */
export interface Remote {
  /** Makes one quick attempt to log in. */
  reachable(ip: string, users: string[]): Promise<string | null>;
  run(ip: string, user: string, cmd: string, timeoutMs: number): Promise<RunResult>;
  /** Copies the committed files of this repo to ~/bench. */
  sendRepo(ip: string, user: string): Promise<RunResult>;
  /** Copies ~/bench/results back. */
  fetchResults(ip: string, user: string, into: string): Promise<RunResult>;
}

/** Plain OpenSSH, with a key and known-hosts file made for this one server. Provider API keys never leave this machine. */
export class Ssh implements Remote {
  private readonly dir: string;
  private readonly root: string;
  private readonly signal: AbortSignal;
  private readonly redact: (s: string) => string;
  constructor(o: { dir: string; root: string; signal: AbortSignal; redact: (s: string) => string }) {
    this.dir = o.dir;
    this.root = o.root;
    this.signal = o.signal;
    this.redact = o.redact;
  }

  private args(ip: string, user: string): string[] {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error(`Odd SSH target ${JSON.stringify(user)}@${JSON.stringify(ip)}`);
    return ['-F', '/dev/null', '-i', join(this.dir, 'key'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${join(this.dir, 'known_hosts')}`, '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8', `${user}@${ip}`];
  }

  /** `before | ssh cmd | after`, with everything readable kept in a log. */
  private pipe(ip: string, user: string, cmd: string, timeoutMs: number, side: { before?: string[]; after?: string[] } = {}): Promise<RunResult> {
    return new Promise((resolve) => {
      const log = openSync(join(this.dir, 'ssh.log'), 'a', 0o600);
      let tail = '';
      const note = (b: Buffer | string): void => {
        const s = this.redact(b.toString());
        writeSync(log, s);
        tail = (tail + s).slice(-4000);
      };
      note(`\n$ ${cmd}\n`);
      const env = { PATH: process.env['PATH'], HOME: process.env['HOME'] };
      const before = side.before ? spawn(side.before[0] as string, side.before.slice(1), { cwd: this.root, env, stdio: ['ignore', 'pipe', 'pipe'] }) : null;
      const ssh = spawn('ssh', [...this.args(ip, user), cmd], { env, stdio: ['pipe', 'pipe', 'pipe'], signal: this.signal });
      const after = side.after ? spawn(side.after[0] as string, side.after.slice(1), { env, stdio: ['pipe', 'ignore', 'pipe'] }) : null;
      const quiet = (): void => undefined;
      ssh.stdin.on('error', quiet);
      if (before) {
        before.stderr.on('data', note);
        before.on('error', (e) => note(e.message));
        before.stdout.pipe(ssh.stdin);
      } else ssh.stdin.end();
      if (after) {
        after.stdin.on('error', quiet);
        after.stderr.on('data', note);
        after.on('error', (e) => note(e.message));
        ssh.stdout.pipe(after.stdin);
      } else ssh.stdout.on('data', note);
      ssh.stderr.on('data', note);
      const t = setTimeout(() => {
        note(`\nstopped after ${Math.round(timeoutMs / 1000)} s\n`);
        ssh.kill('SIGKILL');
      }, timeoutMs);
      let done = false;
      const finish = (code: number): void => {
        if (done) return;
        done = true;
        clearTimeout(t);
        closeSync(log);
        resolve({ code, tail });
      };
      ssh.on('error', (e) => {
        if (!done) note(e.message);
        finish(255);
      });
      ssh.on('close', (code) => {
        if (!after || after.exitCode !== null) finish(code ?? 137);
        else after.on('close', (c) => finish(code || c || 0));
      });
    });
  }

  async reachable(ip: string, users: string[]): Promise<string | null> {
    for (const u of users) if ((await this.pipe(ip, u, 'true', 20_000)).code === 0) return u;
    return null;
  }
  run(ip: string, user: string, cmd: string, timeoutMs: number): Promise<RunResult> {
    return this.pipe(ip, user, cmd, timeoutMs);
  }
  sendRepo(ip: string, user: string): Promise<RunResult> {
    return this.pipe(ip, user, 'rm -rf ~/bench && mkdir ~/bench && tar -xf - -C ~/bench', 300_000, { before: ['git', 'archive', '--format=tar', 'HEAD'] });
  }
  fetchResults(ip: string, user: string, into: string): Promise<RunResult> {
    return this.pipe(ip, user, `${user === 'root' ? '' : 'sudo '}tar -czf - -C ~/bench/results metal`, 300_000, { after: ['tar', '-xzf', '-', '-C', into, '--no-same-owner'] });
  }
}
