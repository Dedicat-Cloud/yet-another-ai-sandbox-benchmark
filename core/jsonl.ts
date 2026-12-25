import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** Appends whole lines in one write and fsyncs, so a crash can only lose or tear the last write. */
export function appendJsonl(path: string, rows: unknown[]): void {
  if (rows.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  let body = rows.map((r) => JSON.stringify(r) + '\n').join('');
  if (existsSync(path)) {
    const cur = readFileSync(path);
    // A torn last line from a crash must not swallow the next record.
    if (cur.length > 0 && cur[cur.length - 1] !== 10) body = '\n' + body;
  }
  const fd = openSync(path, 'a', 0o600);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function readJsonl<T>(path: string): { row: T; line: number }[] {
  if (!existsSync(path)) return [];
  const out: { row: T; line: number }[] = [];
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((l, i) => {
      if (!l.trim()) return;
      try {
        out.push({ row: JSON.parse(l) as T, line: i + 1 });
      } catch {
        // Torn write from a crash. The attempt has no record, so it will be run again.
      }
    });
  return out;
}
