/**
 * The in-process limiter store never evicts a live bucket (#894).
 *
 * MemoryStore used to cap itself by sorting every bucket on `resetAt` and
 * deleting the earliest, whether or not its window had closed. A deleted live
 * bucket restarts at zero: for the 24-hour fee bucket that is a fresh daily
 * spend allowance, the sponsored-spend bug the store's header says the design
 * exists to prevent. (A lone fee bucket sorts last, so it was lost only once
 * enough other live buckets, such as other callers' fee buckets, pushed the
 * earliest ones out first. Every live bucket was exposed.)
 *
 * THE FULL-MAP RULE under test: past `maxSize`, expired buckets are dropped; a
 * live bucket is never dropped; if every bucket is live the map grows and warns
 * once per overflow.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/rate-limit-store.js';

const NOW = 1_000_000;
const DAY = 86_400;

function storeWith(maxSize, warnings = []) {
  return new MemoryStore(maxSize, { warn: message => warnings.push(message) });
}

describe('a live bucket survives a full map', () => {
  test('a fee bucket survives when the map fills with request buckets', async () => {
    const store = storeWith(5);
    await store.increment('owner0:fee:86400', 5_000, NOW + DAY, NOW);
    for (let i = 0; i < 20; i++) await store.increment(`ip${i}:req:60`, 1, NOW + 60, NOW);

    assert.deepEqual(await store.get('owner0:fee:86400', NOW), {
      count: 5_000,
      resetAt: NOW + DAY,
    });
  });

  test('every live bucket survives, not just the fee bucket', async () => {
    const store = storeWith(5);
    for (let i = 0; i < 20; i++) await store.increment(`ip${i}:req:60`, 1, NOW + 60, NOW);

    for (let i = 0; i < 20; i++) {
      assert.equal((await store.get(`ip${i}:req:60`, NOW))?.count, 1, `ip${i}`);
    }
    assert.equal(store.map.size, 20, 'the map grew past maxSize instead of shedding');
  });

  test("earlier callers' live fee buckets are not pushed out by later ones", async () => {
    // The shape the old sort lost: many owners, each with a live 24 h bucket,
    // each created a little later than the last, so the earliest resetAt is the
    // oldest owner.
    const store = storeWith(10);
    for (let i = 0; i < 25; i++) {
      await store.increment(`owner${i}:fee:86400`, 1_000 + i, NOW + i + DAY, NOW + i);
    }
    for (let i = 0; i < 25; i++) {
      const bucket = await store.get(`owner${i}:fee:86400`, NOW + 25);
      assert.equal(bucket?.count, 1_000 + i, `owner${i} still held to their spend`);
    }
  });

  test('a surviving bucket keeps accumulating and enforces the same count', async () => {
    const store = storeWith(3);
    await store.increment('owner0:fee:86400', 400, NOW + DAY, NOW);
    for (let i = 0; i < 10; i++) await store.increment(`ip${i}:req:60`, 1, NOW + 60, NOW);

    const after = await store.increment('owner0:fee:86400', 600, NOW + DAY, NOW + 1);
    assert.equal(after.count, 1_000);
    assert.equal(after.resetAt, NOW + DAY);
  });

  test('the bucket just incremented is never the one lost', async () => {
    const store = storeWith(2);
    await store.increment('a', 1, NOW + 10, NOW);
    await store.increment('b', 1, NOW + 20, NOW);
    const result = await store.increment('c', 7, NOW + 5, NOW);
    assert.equal(result.count, 7);
    assert.equal((await store.get('c', NOW))?.count, 7);
  });
});

describe('expired buckets are dropped first', () => {
  test('once past maxSize, closed windows go and open ones stay', async () => {
    const store = storeWith(4);
    for (let i = 0; i < 6; i++) await store.increment(`old${i}:req:60`, 1, NOW + 60, NOW);
    // 70 s later every request bucket has closed. The fee bucket has not.
    await store.increment('owner0:fee:86400', 10, NOW + 70 + DAY, NOW + 70);
    for (let i = 0; i < 3; i++) await store.increment(`new${i}:req:60`, 1, NOW + 130, NOW + 70);

    for (let i = 0; i < 6; i++) assert.equal(store.map.has(`old${i}:req:60`), false, `old${i}`);
    assert.equal(store.map.has('owner0:fee:86400'), true);
    for (let i = 0; i < 3; i++) assert.equal(store.map.has(`new${i}:req:60`), true, `new${i}`);
    assert.ok(store.map.size <= 4, `size ${store.map.size} is back under the target`);
  });

  test('a bucket with no finite window is dropped, as sweep drops it', async () => {
    const store = storeWith(1);
    store.map.set('malformed', { count: 3, resetAt: Number.NaN });
    await store.increment('a', 1, NOW + 60, NOW);
    await store.increment('b', 1, NOW + 60, NOW);
    assert.equal(store.map.has('malformed'), false);
  });

  test('the map under its target is never touched', async () => {
    const store = storeWith(10);
    for (let i = 0; i < 10; i++) await store.increment(`k${i}`, 1, NOW + 60, NOW);
    assert.equal(store.map.size, 10);
  });
});

describe('overflow is loud, once', () => {
  test('one warning when every bucket is live and the map outgrows its target', async () => {
    const warnings = [];
    const store = storeWith(5, warnings);
    for (let i = 0; i < 30; i++) await store.increment(`ip${i}:req:60`, 1, NOW + 60, NOW);

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /live buckets, over its target of 5/);
    assert.match(warnings[0], /never evicted/);
  });

  test('the warning never carries a bucket id', async () => {
    const warnings = [];
    const store = storeWith(1, warnings);
    await store.increment('secret-key-id:fee:86400', 1, NOW + DAY, NOW);
    await store.increment('203.0.113.9:req:60', 1, NOW + 60, NOW);
    await store.increment('another:req:60', 1, NOW + 60, NOW);
    assert.equal(warnings.length, 1);
    assert.ok(!/secret-key-id|203\.0\.113\.9|another/.test(warnings[0]));
  });

  test('no warning while the map fits', async () => {
    const warnings = [];
    const store = storeWith(10, warnings);
    for (let i = 0; i < 10; i++) await store.increment(`k${i}`, 1, NOW + 60, NOW);
    assert.deepEqual(warnings, []);
  });

  test('a second episode warns again after the map has dropped back under its target', async () => {
    const warnings = [];
    const store = storeWith(3, warnings);
    for (let i = 0; i < 8; i++) await store.increment(`a${i}`, 1, NOW + 60, NOW);
    assert.equal(warnings.length, 1);

    // Everything closes; the next increment past the target sheds and resets.
    for (let i = 0; i < 3; i++) await store.increment(`b${i}`, 1, NOW + 200, NOW + 100);
    assert.ok(store.map.size <= 3);
    assert.equal(warnings.length, 1, 'the shed that got back under did not warn');

    for (let i = 0; i < 8; i++) await store.increment(`c${i}`, 1, NOW + 400, NOW + 300);
    assert.equal(warnings.length, 2, 'a new overflow is a new warning');
  });

  test('a map of live buckets is not rescanned on every increment', async () => {
    const store = storeWith(10);
    for (let i = 0; i < 50; i++) await store.increment(`k${i}`, 1, NOW + 60, NOW);

    let walked = 0;
    const entries = store.map.entries.bind(store.map);
    store.map.entries = () => {
      walked++;
      return entries();
    };
    for (let i = 50; i < 55; i++) await store.increment(`k${i}`, 1, NOW + 60, NOW);
    assert.ok(walked < 5, `walked the map ${walked} times for 5 increments`);
  });
});

describe('what did not change', () => {
  test('get hides an expired bucket and increment restarts it', async () => {
    const store = storeWith(10);
    await store.increment('k', 4, NOW + 60, NOW);
    assert.equal(await store.get('k', NOW + 60), undefined);
    const restarted = await store.increment('k', 1, NOW + 120, NOW + 60);
    assert.deepEqual(restarted, { count: 1, resetAt: NOW + 120 });
  });

  test('the default target is still 10000 and sweep still drops closed windows', async () => {
    const store = new MemoryStore();
    assert.equal(store.maxSize, 10000);
    await store.increment('a', 1, NOW + 60, NOW);
    await store.increment('b', 1, NOW + 600, NOW);
    await store.sweep(NOW + 100);
    assert.equal(store.map.has('a'), false);
    assert.equal(store.map.has('b'), true);
  });
});
