import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SlidingWindow } from '../src/window.js';

test('allows exactly max calls in a window', () => {
  const w = new SlidingWindow({ max: 2, windowMs: 1000 });
  assert.deepEqual([w.allow('a', 0), w.allow('a', 1), w.allow('a', 2)], [true, true, false]);
});

test('allows a call again when the oldest one leaves the window', () => {
  const w = new SlidingWindow({ max: 1, windowMs: 1000 });
  assert.equal(w.allow('a', 0), true);
  assert.equal(w.allow('a', 999), false);
  assert.equal(w.allow('a', 1000), true);
});

test('counts each key on its own', () => {
  const w = new SlidingWindow({ max: 1, windowMs: 1000 });
  assert.equal(w.allow('a', 0), true);
  assert.equal(w.allow('b', 0), true);
});

test('prune drops only idle keys', () => {
  const w = new SlidingWindow({ max: 5, windowMs: 1000 });
  w.allow('old', 0);
  w.allow('new', 900);
  assert.equal(w.prune(1000), 1);
});
