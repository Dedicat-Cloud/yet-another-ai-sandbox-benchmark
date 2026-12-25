import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** One run at a time per results folder. Otherwise a second run's reaper could delete the first run's sandboxes. */
export function lock(resultsDir: string): () => void {
  mkdirSync(resultsDir, { recursive: true });
  const path = join(resultsDir, '.lock');
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(path, 'utf8'));
      if (pid && alive(pid)) throw new Error(`Another bench process (PID ${pid}) is using ${resultsDir}`, { cause: e });
      rmSync(path, { force: true });
    }
  }
  throw new Error(`Could not lock ${resultsDir}`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
