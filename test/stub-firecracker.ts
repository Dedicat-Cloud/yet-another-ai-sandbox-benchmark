/**
 * A stand-in for the firecracker binary. It speaks the documented API and vsock handshake, and runs the real
 * guest agent as an ordinary process. It proves our side of the conversation. It is not Firecracker, and
 * passing against it says nothing about a real microVM.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createNet } from 'node:net';
import { join } from 'node:path';

const PROBE = join(import.meta.dirname, '..', 'probe', 'dist', `probe-linux-${process.arch === 'arm64' ? 'arm64' : 'amd64'}`);
const arg = (n: string): string | undefined => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const vm = process.cwd();
const guest = join(vm, 'guest');
let agentSock = '';
let mark = '';
let paused = false;

const tree = (): number[] =>
  readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number).filter((p) => {
    try {
      return readFileSync(`/proc/${p}/environ`, 'latin1').includes(`STUB_VM=${mark}\0`);
    } catch {
      return false;
    }
  });
const signal = (s: NodeJS.Signals): void => {
  for (const p of tree()) {
    try {
      process.kill(p, s);
    } catch {
      // Gone.
    }
  }
};

function boot(): void {
  mark = `${vm}#${process.pid}`;
  agentSock = join(vm, 'a.sock');
  mkdirSync(guest, { recursive: true });
  spawn(PROBE, ['agent', '-unix', agentSock], { cwd: guest, detached: true, stdio: 'ignore', env: { PATH: process.env['PATH'], HOME: guest, STUB_VM: mark } }).unref();
  // A real guest dies with its VM. Here a watchdog does that once the VM's folder is gone.
  spawn('sh', ['-c', `while [ -d '${guest}' ]; do sleep 0.2; done; for p in $(grep -lF 'STUB_VM=${mark}' /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); do [ $p = $$ ] || kill -9 $p; done`], { cwd: '/', detached: true, stdio: 'ignore' }).unref();
}

createNet((host) => {
  if (paused || !existsSync(agentSock)) return void host.destroy();
  host.once('data', (b) => {
    if (b.toString() !== 'CONNECT 52\n') return void host.destroy();
    const g = connect(agentSock, () => {
      host.write('OK 1073741824\n');
      host.pipe(g).pipe(host);
    });
    g.on('error', () => host.destroy());
    host.on('error', () => g.destroy());
  });
}).listen('v.sock');

createServer((q, a) => {
  let s = '';
  q.on('data', (x) => (s += String(x))).on('end', () => {
    const b = JSON.parse(s) as Record<string, string> & { mem_backend?: { backend_type: string; backend_path: string }; resume_vm?: boolean };
    const done = (code: number, msg = ''): void => void a.writeHead(code).end(msg);
    const is = (m: string, u: string): boolean => q.method === m && q.url === u;
    if (is('PATCH', '/vm') && (b['state'] === 'Paused' || b['state'] === 'Resumed')) {
      paused = b['state'] === 'Paused';
      signal(paused ? 'SIGSTOP' : 'SIGCONT');
      done(204);
    } else if (is('PUT', '/snapshot/create')) {
      if (!paused) return done(400, '{"fault_message":"the VM is not paused"}');
      if (b['snapshot_type'] !== 'Full' || !b['snapshot_path'] || !b['mem_file_path']) return done(400, 'bad body');
      const copy = `${b['snapshot_path']}.guest`;
      cpSync(guest, copy, { recursive: true });
      writeFileSync(b['snapshot_path'], JSON.stringify({ vm, mark, agentSock, copy: copy.startsWith('/') ? copy : join(vm, copy) }));
      writeFileSync(b['mem_file_path'], 'mem');
      done(204);
    } else if (is('PUT', '/snapshot/load')) {
      if (agentSock) return done(400, 'already configured');
      if (b.mem_backend?.backend_type !== 'File' || !existsSync(b.mem_backend.backend_path) || !b.resume_vm) return done(400, 'bad mem_backend');
      const st = JSON.parse(readFileSync(b['snapshot_path'] as string, 'utf8')) as { vm: string; mark: string; agentSock: string; copy: string };
      if (st.vm === vm) {
        ({ mark, agentSock } = st);
        signal('SIGCONT');
      } else {
        // Processes cannot be cloned here, so a copy gets its files only.
        cpSync(st.copy, guest, { recursive: true });
        boot();
      }
      done(204);
    } else done(400, `unexpected ${q.method} ${q.url}`);
  });
}).listen(arg('--api-sock'));

const cfg = arg('--config-file');
if (cfg) {
  const c = JSON.parse(readFileSync(cfg, 'utf8')) as { 'boot-source'?: { kernel_image_path: string }; drives?: { path_on_host: string; is_root_device: boolean; is_read_only: boolean }[]; 'machine-config'?: { vcpu_count: number; mem_size_mib: number }; vsock?: { uds_path: string } };
  const root = c.drives?.find((d) => d.is_root_device);
  const good = existsSync(c['boot-source']?.kernel_image_path ?? '') && root?.is_read_only === true && c.drives?.every((d) => existsSync(d.path_on_host)) && c['machine-config']?.vcpu_count === 2 && c['machine-config'].mem_size_mib === 4096 && c.vsock?.uds_path === 'v.sock';
  if (!good) {
    console.error('stub: bad VM config');
    process.exit(1);
  }
  boot();
}
