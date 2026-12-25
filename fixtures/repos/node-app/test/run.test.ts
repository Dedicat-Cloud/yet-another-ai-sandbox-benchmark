import { test } from 'node:test';

// The benchmark picks a new value for each attempt, so an old report cannot pass as a new one.
test(`nonce ${process.env['YAASB_NONCE'] ?? 'none'}`, () => {});
