/**
 * BIGINT counts stay exact through the shared store and the limiter (#891).
 *
 * The fee bucket holds a day of stroops in a BIGINT column. PostgresStore
 * used to read it back with Number(), which rounds above 2^53 - 1, so the
 * ceiling check compared a rounded count with the limit. The store now
 * returns an exact integer (a Number while safe, a BigInt above that) and the
 * limiter compares with BigInt arithmetic.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresStore, exactCount } from '../src/rate-limit-store.js';
import { RateLimiter } from '../src/rate-limit.js';

const TWO_53 = 2n ** 53n; // 9007199254740992, the first integer a Number can't step past by 1

function pgMockPool(rows) {
  return {
    async query() {
      return { rows };
    },
  };
}

/** A store that reports a fixed bucket, the shape the limiter reads. */
function fixedStore(count) {
  return {
    async get() {
      return { count, resetAt: 4_000_000_000 };
    },
    async increment() {
      return { count, resetAt: 4_000_000_000 };
    },
    async sweep() {},
  };
}

describe('exactCount', () => {
  test('keeps safe integers as Numbers', () => {
    assert.equal(exactCount('5'), 5);
    assert.equal(exactCount(6n), 6);
    assert.equal(exactCount(7), 7);
    assert.equal(exactCount(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
    assert.equal(exactCount(undefined), 0);
  });

  test('returns a BigInt, exactly, above 2^53 - 1', () => {
    assert.equal(exactCount('9007199254740993'), TWO_53 + 1n);
    assert.equal(exactCount(' 9007199254740993 '), TWO_53 + 1n);
    assert.equal(exactCount(2n ** 62n + 7n), 2n ** 62n + 7n);
    // The bug: the old read rounded this to 2^53.
    assert.equal(Number('9007199254740993'), 9007199254740992);
  });
});

describe('PostgresStore returns the exact count (#891)', () => {
  test('get() above 2^53 (BIGINT as a string, as node-postgres sends it)', async () => {
    const store = new PostgresStore({
      pool: pgMockPool([{ count: '9007199254740993', reset_at: '60000' }]),
    });
    const bucket = await store.get('fee-bucket', 10);
    assert.equal(bucket.count, TWO_53 + 1n);
    assert.equal(bucket.resetAt, 60000);
  });

  test('increment() above 2^53 (BIGINT parsed to a BigInt by the pool)', async () => {
    const store = new PostgresStore({
      pool: pgMockPool([{ count: 2n ** 60n + 3n, reset_at: 60000n }]),
    });
    const bucket = await store.increment('fee-bucket', 3, 60000, 10);
    assert.equal(bucket.count, 2n ** 60n + 3n);
  });

  test('ordinary counts are still plain Numbers', async () => {
    const store = new PostgresStore({ pool: pgMockPool([{ count: '42', reset_at: '60000' }]) });
    const bucket = await store.get('b', 10);
    assert.equal(bucket.count, 42);
    assert.equal(typeof bucket.count, 'number');
  });
});

describe('the limiter compares the exact count (#891)', () => {
  // limit = 2^53 + 2 is exactly representable as a Number (it is even);
  // count = 2^53 + 1 is not, and rounds to 2^53.
  const limit = Number(TWO_53 + 2n);
  const count = TWO_53 + 1n;

  test('a reservation that crosses the ceiling is refused', async () => {
    const limiter = new RateLimiter({ global: {}, keys: {} }, fixedStore(count));
    // 2^53 + 1 + 2 = 2^53 + 3 > 2^53 + 2.
    const res = await limiter._check('owner', 'fee', 86400, limit, 2);
    assert.equal(res.allowed, false);
    // Through Number the same check passed: 2^53 + 2 > 2^53 + 2 is false.
    assert.equal(Number(count) + 2 > limit, false, 'the rounded comparison is the bug');
  });

  test('a reservation that lands exactly on the ceiling is allowed with 0 left', async () => {
    const limiter = new RateLimiter({ global: {}, keys: {} }, fixedStore(count));
    const res = await limiter._check('owner', 'fee', 86400, limit, 1);
    assert.equal(res.allowed, true);
    assert.equal(res.remaining, 0);
  });

  test('remaining after a recorded request is exact', () => {
    const limiter = new RateLimiter({ global: {}, keys: {} }, fixedStore(count));
    assert.equal(limiter._postRecordRemaining(limit, { count }), 1);
    assert.equal(limiter._postRecordRemaining(limit, { count: TWO_53 + 5n }), 0);
    // Unchanged behaviour for ordinary and failed records.
    assert.equal(limiter._postRecordRemaining(10, { count: 4 }), 6);
    assert.equal(limiter._postRecordRemaining(10, { count: NaN }), 9);
  });

  test('ordinary Number counts behave exactly as before', async () => {
    const limiter = new RateLimiter({ global: {}, keys: {} }, fixedStore(7));
    assert.deepEqual(
      (({ allowed, remaining }) => ({ allowed, remaining }))(
        await limiter._check('o', 'settle', 60, 10, 1),
      ),
      { allowed: true, remaining: 2 },
    );
    assert.equal((await limiter._check('o', 'settle', 60, 10, 4)).allowed, false);
    assert.equal((await limiter._check('o', 'settle', 60, Infinity, 4)).allowed, true);
  });

  test('GET /usage stays JSON-serialisable with a count past 2^53', async () => {
    const limiter = new RateLimiter({ global: {}, keys: {} }, fixedStore(count));
    const usage = await limiter.getUsage('key-1');
    assert.equal(typeof usage.fee_spd, 'number');
    assert.doesNotThrow(() => JSON.stringify(usage));
  });
});
