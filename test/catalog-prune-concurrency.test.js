/**
 * pruneExpired against a concurrent upsert and an in-flight read (#938).
 *
 * pruneExpired judged an entry expired and then removed whatever sat at its key and
 * decremented that payTo. A write that lands between the judgement and the removal
 * re-creates the listing at the same key, so the old code deleted the live listing
 * and released its quota. These tests stand a writer in that gap by hooking
 * `_isExpired` (the point where prune makes its decision) and check that the
 * re-created listing survives, the per-payTo count always equals the listings that
 * exist, and a reader holding the pruned entry still has all of it.
 */
import { test, describe, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryCatalogStore } from '../src/catalog/memory.js';

const TTL_MS = 60_000;
const PAY_TO = 'G_PRUNE_RACE';

function listing(n, payTo = PAY_TO) {
  return { type: 'http', url: `http://race.example/${n}`, payTo };
}

/** payTo -> number of listings that actually exist, from the map itself. */
function recount(store) {
  const counts = new Map();
  for (const entry of store.resources.values()) {
    counts.set(entry.payTo, (counts.get(entry.payTo) ?? 0) + 1);
  }
  return counts;
}

/**
 * A store whose expiry check runs `writer` once, right after prune has judged the
 * entry at `url` expired: the gap between deciding and removing.
 */
function storeWithWriterInTheGap(url, writer) {
  const store = new MemoryCatalogStore({ catalogVerifyTtlMs: TTL_MS });
  let fired = false;
  const isExpired = store._isExpired.bind(store);
  store._isExpired = entry => {
    const expired = isExpired(entry);
    if (expired && !fired && entry.url === url) {
      fired = true;
      writer(store);
    }
    return expired;
  };
  return store;
}

describe('pruneExpired is safe against concurrent upserts and readers (#938)', () => {
  afterEach(() => mock.timers.reset());

  test('a listing re-created by a settlement during the prune survives with its quota', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const store = storeWithWriterInTheGap('http://race.example/0', s => {
      // upsertResource does all of its bookkeeping before its first await, so this
      // call has already replaced the entry when it returns its promise.
      s.upsertResource(listing(0), 'settle');
    });
    await store.upsertResource(listing(0), 'verify');
    await store.upsertResource(listing(1), 'manual');
    mock.timers.tick(TTL_MS + 1);

    const pruned = await store.pruneExpired();

    assert.equal(pruned, 0, 'the entry judged expired was replaced, so nothing was removed');
    const live = await store.getResource('http://race.example/0');
    assert.ok(live, 'the settled listing must still be served');
    assert.equal(live.provisional, false);
    assert.equal(store.payToCounts.get(PAY_TO), 2);
    assert.deepEqual(store.payToCounts, recount(store));
  });

  test('a delete and re-create during the prune never decrements twice', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const store = storeWithWriterInTheGap('http://race.example/0', s => {
      s.deleteResource('http://race.example/0');
      s.upsertResource(listing(0), 'manual');
    });
    await store.upsertResource(listing(0), 'verify');
    await store.upsertResource(listing(1), 'manual');
    mock.timers.tick(TTL_MS + 1);

    await store.pruneExpired();

    assert.ok(await store.getResource('http://race.example/0'), 're-created listing is live');
    assert.equal(store.payToCounts.get(PAY_TO), 2, 'one increment per listing, one each');
    assert.deepEqual(store.payToCounts, recount(store));
  });

  test('a re-created listing keeps holding the payTo cap', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const store = storeWithWriterInTheGap('http://race.example/0', s => {
      s.upsertResource(listing(0), 'settle');
    });
    store.maxResourcesPerPayTo = 2;
    await store.upsertResource(listing(0), 'verify');
    await store.upsertResource(listing(1), 'manual');
    mock.timers.tick(TTL_MS + 1);

    await store.pruneExpired();

    await assert.rejects(
      () => store.upsertResource(listing(2), 'manual'),
      /maximum resources per payTo \(2\) exceeded/,
      'two live listings still fill a cap of two',
    );
  });

  test('a read that already holds the entry completes after the prune', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const store = new MemoryCatalogStore({ catalogVerifyTtlMs: TTL_MS });
    await store.upsertResource({ ...listing(0), description: 'weather' }, 'verify');
    const held = await store.getResource('http://race.example/0');
    const before = { ...held };
    mock.timers.tick(TTL_MS + 1);

    assert.equal(await store.pruneExpired(), 1);

    assert.deepEqual(held, before, 'the pruned entry object is left whole for its reader');
    assert.equal(await store.getResource('http://race.example/0'), null);
    assert.equal(store.payToCounts.get(PAY_TO), undefined);
  });

  test('a plain sweep still removes each expired entry and decrements once', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const store = new MemoryCatalogStore({ catalogVerifyTtlMs: TTL_MS });
    for (let i = 0; i < 5; i++) await store.upsertResource(listing(i), 'verify');
    await store.upsertResource(listing(5), 'manual');
    await store.upsertResource(listing(6, 'G_OTHER'), 'verify');
    const version = store.getVersion();
    mock.timers.tick(TTL_MS + 1);

    assert.equal(await store.pruneExpired(), 6);

    assert.equal(store.resources.size, 1);
    assert.equal(store.payToCounts.get(PAY_TO), 1);
    assert.equal(store.payToCounts.has('G_OTHER'), false);
    assert.deepEqual(store.payToCounts, recount(store));
    assert.equal(store.getVersion(), version + 1, 'one version bump for the sweep');
    assert.equal(await store.pruneExpired(), 0, 'a second sweep finds nothing');
    assert.equal(store.getVersion(), version + 1, 'an empty sweep leaves the version alone');
  });
});
