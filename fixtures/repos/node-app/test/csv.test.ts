import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCsv } from '../src/csv.js';

test('parses quoted fields', () => {
  assert.deepEqual(parseCsv('a,"b,c"\n"d""e","f\ng"\n'), [['a', 'b,c'], ['d"e', 'f\ng']]);
});

test('keeps a trailing empty field', () => {
  assert.deepEqual(parseCsv('a,\n'), [['a', '']]);
});
