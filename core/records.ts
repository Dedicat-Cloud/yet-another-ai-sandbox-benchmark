import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import { appendJsonl, readJsonl } from './jsonl.ts';
import type { Redactor } from './redact.ts';
import type { BenchRecord } from './types.ts';

const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
(addFormats as unknown as (a: Ajv) => void)(ajv);
const validate = ajv.compile(JSON.parse(readFileSync(join(import.meta.dirname, 'record.schema.json'), 'utf8')) as object);

export function checkRecord(r: unknown): string | null {
  return validate(r) ? null : ajv.errorsText(validate.errors);
}

/** Append-only. There is no update or delete, on purpose. */
export class Recorder {
  readonly path: string;
  private readonly redactor: Redactor;
  constructor(path: string, redactor: Redactor) {
    this.path = path;
    this.redactor = redactor;
  }
  /** All rows go in one write, so a burst is stored whole or not at all. */
  append(rows: BenchRecord[]): void {
    const clean = rows.map((r) => this.redactor.deep(r));
    for (const r of clean) {
      const bad = checkRecord(r);
      if (bad) throw new Error(`Refusing to store an invalid record (${r.attempt_key}): ${bad}`);
    }
    appendJsonl(this.path, clean);
  }
}

export interface StoredRecord {
  record: BenchRecord;
  file: string;
  line: number;
}

export function loadRecords(path: string): StoredRecord[] {
  return readJsonl<BenchRecord>(path).map(({ row, line }) => {
    const bad = checkRecord(row);
    if (bad) throw new Error(`${path}:${line} is not a valid record: ${bad}`);
    return { record: row, file: path, line };
  });
}
