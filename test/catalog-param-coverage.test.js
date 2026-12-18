import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalizeDiscoveryParams } from '../src/catalog/discovery-cache.js';
import { toEpochMillis, searchCacheKey, _scopedSearchParams } from '../src/catalog/search.js';

describe('canonicalizeDiscoveryParams (#971)', () => {
  test('sorts keys, drops nullish values, and sorts scalar arrays', () => {
    assert.equal(
      canonicalizeDiscoveryParams({ b: '2', a: 1, gone: undefined, nil: null, tags: ['z', 'a'] }),
      JSON.stringify({ a: '1', b: '2', tags: ['a', 'z'] }),
    );
    assert.equal(canonicalizeDiscoveryParams({ b: 2, a: 1 }), '{"a":"1","b":"2"}');
    assert.equal(
      canonicalizeDiscoveryParams({ b: 2, a: 1 }),
      canonicalizeDiscoveryParams({ a: 1, b: 2 }),
    );
  });
  test('serializes nested objects stably and sorts arrays containing objects', () => {
    assert.equal(
      canonicalizeDiscoveryParams({ filters: { z: 1, a: 2 } }),
      JSON.stringify({ filters: '{"a":2,"z":1}' }),
    );
    const one = canonicalizeDiscoveryParams({ filters: [{ b: 2, a: 1 }, { a: 0 }] });
    const two = canonicalizeDiscoveryParams({ filters: [{ a: 0 }, { a: 1, b: 2 }] });
    assert.equal(one, two);
  });
});

describe('toEpochMillis (#976)', () => {
  test('pins exact millisecond boundary and invalid inputs', () => {
    assert.equal(toEpochMillis(null), null);
    assert.equal(toEpochMillis('1970-01-01T00:00:00.001Z'), 1);
    assert.equal(toEpochMillis('nope'), null);
  });
  test('accepts Date, finite number and parseable strings', () => {
    assert.equal(
      toEpochMillis(new Date('2026-01-02T03:04:05Z')),
      Date.parse('2026-01-02T03:04:05Z'),
    );
    assert.equal(toEpochMillis(1700000000000), 1700000000000);
    assert.equal(toEpochMillis('2026-01-02T03:04:05Z'), Date.parse('2026-01-02T03:04:05Z'));
  });
  test('returns null for missing, invalid or non-scalar values without throwing', () => {
    for (const v of [null, undefined, new Date('invalid'), NaN, Infinity, 'not-a-date', {}, []])
      assert.equal(toEpochMillis(v), null);
  });
});

describe('searchCacheKey (#977)', () => {
  test('normalizes key order, whitespace, case, Unicode NFC and default pagination', () => {
    assert.equal(
      searchCacheKey({ query: ' Café ', limit: 20 }),
      searchCacheKey({ limit: 20, query: 'cafe\u0301' }),
    );
    assert.equal(
      searchCacheKey({ query: 'api' }),
      searchCacheKey({ query: 'api', limit: 20, offset: 0 }),
    );
  });
  test('keeps scoped filters, cursor, extensions and page slices distinct', () => {
    assert.notEqual(
      searchCacheKey({ query: 'api', network: 'stellar:pubnet' }),
      searchCacheKey({ query: 'api', network: 'stellar:testnet' }),
    );
    assert.notEqual(
      searchCacheKey({ query: 'api', cursor: 'a' }),
      searchCacheKey({ query: 'api', cursor: 'b' }),
    );
    assert.equal(
      searchCacheKey({ query: 'api', extensions: ['z', 'a'] }),
      searchCacheKey({ query: 'api', extensions: ['a', 'z'] }),
    );
    assert.notEqual(
      searchCacheKey({ query: 'api', limit: 5 }),
      searchCacheKey({ query: 'api', limit: 10 }),
    );
  });
});

describe('_scopedSearchParams (#979)', () => {
  test('lists every filter and page field the search key pins', () => {
    assert.deepEqual(_scopedSearchParams(), [
      'type',
      'payTo',
      'scheme',
      'network',
      'limit',
      'offset',
      'cursor',
    ]);
  });
});
