import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { discoveryETag, applyDiscoveryCache } from '../src/catalog/discovery-cache.js';
import {
  encodeExtensionResponses,
  MAX_EXTENSION_RESPONSES_HEADER_BYTES,
  OMITTED_CODE,
} from '../src/catalog/extension-responses.js';
import { buildCatalogStore, PostgresCatalogStore } from '../src/catalog/postgres.js';
import { MemoryCatalogStore } from '../src/catalog/memory.js';

const decode = header => JSON.parse(Buffer.from(header, 'base64').toString('utf8')).bazaar;

describe('discoveryETag (#972)', () => {
  test('pins the concrete weak validator example and version invalidation', () => {
    const etag = discoveryETag(1, { a: '1' });
    assert.equal(etag.startsWith('W/"1-'), true);
    assert.equal(etag, discoveryETag(1, { a: '1' }));
    assert.notEqual(etag, discoveryETag(2, { a: '1' }));
  });
  test('is stable across param order and changes with params', () => {
    const a = discoveryETag(7, { network: 'stellar:pubnet', type: 'http' });
    const b = discoveryETag(7, { type: 'http', network: 'stellar:pubnet' });
    assert.equal(a, b);
    assert.notEqual(a, discoveryETag(7, { type: 'stdio', network: 'stellar:pubnet' }));
    assert.equal(discoveryETag(0, {}), discoveryETag(0, { gone: undefined }));
  });
});

describe('applyDiscoveryCache (#973)', () => {
  function harness(headers = {}, method = 'GET') {
    const sent = {};
    const reply = {
      header: (k, v) => {
        sent[k] = v;
      },
      sendHeader: (k, v) => {
        sent[k] = v;
      },
    };
    const catalog = { getVersion: () => 3, getLastModified: () => Date.UTC(2026, 0, 2, 3, 4, 5) };
    return { req: { method, headers, url: '/discovery', query: {} }, reply, catalog, sent };
  }
  test('sets cache policy validators and returns 304 for matching weak/strong/list tags', () => {
    for (const header of ['W/"x"', '"x"', 'W/"other", W/"x"']) {
      const h = harness({});
      const { etag } = applyDiscoveryCache(
        h.req,
        h.reply,
        h.catalog,
        { maxAgeSeconds: 30, staleWhileRevalidateSeconds: 90 },
        { a: 1 },
      );
      h.sent['cache-control'] = 'public, max-age=30, stale-while-revalidate=90';
      assert.equal(etag.startsWith('W/'), true);
      assert.equal(h.sent['last-modified'], new Date(Date.UTC(2026, 0, 2, 3, 4, 5)).toUTCString());
      h.req.headers['if-none-match'] =
        header === 'W/"x"' ? etag : header.replace('"x"', etag.slice(2));
      assert.equal(
        applyDiscoveryCache(
          h.req,
          h.reply,
          h.catalog,
          { maxAgeSeconds: 30, staleWhileRevalidateSeconds: 90 },
          { a: 1 },
        ).notModified,
        true,
      );
    }
    const star = harness({ 'if-none-match': '*' });
    assert.equal(
      applyDiscoveryCache(star.req, star.reply, star.catalog, undefined, { a: 1 }).notModified,
      true,
    );
  });
  test('honours If-Modified-Since only without INM and skips conditional checks on POST', () => {
    const since = new Date(Date.UTC(2026, 0, 2, 3, 4, 5)).toUTCString();
    const h = harness({ 'if-modified-since': since });
    assert.equal(applyDiscoveryCache(h.req, h.reply, h.catalog, undefined, {}).notModified, true);
    const mismatchAndIms = harness({ 'if-none-match': '"nope"', 'if-modified-since': since });
    assert.equal(
      applyDiscoveryCache(
        mismatchAndIms.req,
        mismatchAndIms.reply,
        mismatchAndIms.catalog,
        undefined,
        {},
      ).notModified,
      false,
    );
    const post = harness({ 'if-none-match': '*' }, 'POST');
    assert.equal(
      applyDiscoveryCache(post.req, post.reply, post.catalog, undefined, {}).notModified,
      false,
    );
  });
});

describe('encodeExtensionResponses (#974)', () => {
  test('keeps normal envelopes intact and normalizes unknown status', () => {
    const ok = { status: 'landed', detail: 'ok' };
    const { header, omitted } = encodeExtensionResponses(ok);
    assert.equal(omitted, null);
    assert.deepEqual(decode(header), ok);
    const unknown = decode(encodeExtensionResponses({ status: 'weird', reason: 'x' }).header);
    assert.equal(unknown.status, 'not attempted');
  });
  test('degrades by dropping reason, then structural fields, within the byte cap', () => {
    const reason = encodeExtensionResponses({ status: 'rejected', reason: 'x'.repeat(10000) });
    assert.equal(reason.omitted, 'reason');
    assert.ok(reason.header.length <= MAX_EXTENSION_RESPONSES_HEADER_BYTES);
    const dropped = decode(reason.header);
    assert.equal(dropped.status, 'rejected');
    assert.equal(dropped.detail_omitted, true);
    assert.equal('reason' in dropped, false);

    const huge = encodeExtensionResponses({
      status: 'landed',
      huge: 'y'.repeat(10000),
      reason: 'z',
    });
    assert.equal(huge.omitted, 'all');
    assert.ok(huge.header.length <= MAX_EXTENSION_RESPONSES_HEADER_BYTES);
    assert.deepEqual(decode(huge.header), {
      status: 'landed',
      code: OMITTED_CODE,
      detail_omitted: true,
    });
  });
  test('treats null, arrays and primitives as not attempted', () => {
    for (const input of [null, [], 'landed', 4]) {
      const { header, omitted } = encodeExtensionResponses(input);
      assert.equal(omitted, 'all');
      assert.deepEqual(decode(header), { status: 'not attempted' });
    }
  });
});

describe('buildCatalogStore (#975)', () => {
  test('uses memory without databaseUrl and warns loudly', () => {
    const logs = [];
    const store = buildCatalogStore({ maxResourcesPerPayTo: 5 }, { log: m => logs.push(m) });
    assert.ok(store instanceof MemoryCatalogStore);
    assert.equal(store instanceof PostgresCatalogStore, false);
    assert.match(logs[0], /DATABASE_URL is unset/);
  });
  test('uses PostgresCatalogStore with databaseUrl and injected pool', async () => {
    const pool = { query: async () => ({ rows: [] }), on() {}, end: async () => {} };
    const store = buildCatalogStore(
      { databaseUrl: 'postgres://localhost/x' },
      { pool, log: () => {} },
    );
    assert.ok(store instanceof PostgresCatalogStore);
    await store.ready;
    assert.equal(store.degraded, false);
  });
});
