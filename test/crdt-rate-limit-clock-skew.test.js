/**
 * CRDT rate limit merge under clock skew (#936).
 *
 * Each region computes reset_at from its own clock, so the same window can differ
 * by a second between regions. The merge in `get` used strict equality and dropped
 * the remote count on any skew. It now treats window ends within
 * `resetSkewToleranceSec` (default 2) as the same window, and still never merges a
 * genuinely different window.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  CrdtRateLimitStore,
  DEFAULT_RESET_SKEW_TOLERANCE_SEC,
} from '../src/crdt-rate-limit-store.js';

const NOW = 1_731_600_000;
const LOCAL_RESET = NOW + 60;

/** Fake pg Pool whose SELECT returns one BIGINT-shaped row, strings as pg does. */
function fakePool(row) {
  return {
    async query(sql) {
      if (/SELECT/.test(sql)) return { rows: row ? [{ ...row }] : [] };
      return { rows: [] };
    },
    async end() {},
    on() {},
  };
}

async function mergedWith(remoteResetAt, options = {}) {
  const crdt = new CrdtRateLimitStore({
    region: 'eu-west-1',
    pool: fakePool({ count: '9', reset_at: String(remoteResetAt) }),
    syncIntervalMs: 60_000,
    ...options,
  });
  crdt.local.set('bucket', { count: 4, resetAt: LOCAL_RESET });
  const got = await crdt.get('bucket', NOW);
  await crdt.close();
  return got;
}

describe('CrdtRateLimitStore merge tolerates clock skew (#936)', () => {
  test('the default tolerance is two seconds', () => {
    assert.equal(DEFAULT_RESET_SKEW_TOLERANCE_SEC, 2);
  });

  test('a remote window one second later still merges', async () => {
    assert.deepEqual(await mergedWith(LOCAL_RESET + 1), { count: 9, resetAt: LOCAL_RESET });
  });

  test('a remote window one second earlier still merges', async () => {
    assert.deepEqual(await mergedWith(LOCAL_RESET - 1), { count: 9, resetAt: LOCAL_RESET });
  });

  test('a skew exactly at the tolerance merges', async () => {
    assert.deepEqual(await mergedWith(LOCAL_RESET + 2), { count: 9, resetAt: LOCAL_RESET });
    assert.deepEqual(await mergedWith(LOCAL_RESET - 2), { count: 9, resetAt: LOCAL_RESET });
  });

  test('a skew one second past the tolerance is ignored', async () => {
    assert.deepEqual(await mergedWith(LOCAL_RESET + 3), { count: 4, resetAt: LOCAL_RESET });
    assert.deepEqual(await mergedWith(LOCAL_RESET - 3), { count: 4, resetAt: LOCAL_RESET });
  });

  test('a genuinely different window is still ignored', async () => {
    assert.deepEqual(await mergedWith(LOCAL_RESET + 60), { count: 4, resetAt: LOCAL_RESET });
    assert.deepEqual(await mergedWith(LOCAL_RESET - 60), { count: 4, resetAt: LOCAL_RESET });
  });

  test('the merge keeps the larger count and the local window end', async () => {
    const crdt = new CrdtRateLimitStore({
      region: 'eu-west-1',
      pool: fakePool({ count: '2', reset_at: String(LOCAL_RESET + 1) }),
      syncIntervalMs: 60_000,
    });
    crdt.local.set('bucket', { count: 4, resetAt: LOCAL_RESET });
    assert.deepEqual(await crdt.get('bucket', NOW), { count: 4, resetAt: LOCAL_RESET });
    await crdt.close();
  });

  test('a tolerance of zero restores exact matching', async () => {
    const options = { resetSkewToleranceSec: 0 };
    assert.deepEqual(await mergedWith(LOCAL_RESET, options), { count: 9, resetAt: LOCAL_RESET });
    assert.deepEqual(await mergedWith(LOCAL_RESET + 1, options), {
      count: 4,
      resetAt: LOCAL_RESET,
    });
  });

  test('a non-numeric remote reset_at is never merged', async () => {
    assert.deepEqual(await mergedWith('not-a-number'), { count: 4, resetAt: LOCAL_RESET });
  });

  test('an invalid tolerance is refused at construction', () => {
    for (const bad of [-1, 1.5, '2', Number.NaN, null]) {
      assert.throws(
        () => new CrdtRateLimitStore({ region: 'r', resetSkewToleranceSec: bad }),
        /resetSkewToleranceSec must be a non-negative integer/,
        String(bad),
      );
    }
  });
});
