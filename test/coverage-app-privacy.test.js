import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuditLogger } from '../src/audit.js';
import { createAssetDecimalsCache } from '../src/asset-cache.js';
import { createApp, createRateLimiterHealthCheck } from '../src/app.js';
import { MemoryCatalogStore } from '../src/catalog/memory.js';
import { testConfig, stubFacilitator, stubRateLimiter } from './helpers/app.js';

describe('createRateLimiterHealthCheck (#962)', () => {
  test('returns a check function that reports failures as {ok:false,error}', async () => {
    const check = createRateLimiterHealthCheck('postgres://invalid host:bad/db');
    assert.equal(typeof check, 'function');
    const result = await check();
    assert.equal(result.ok, false);
    assert.equal(typeof result.error, 'string');
  });
});

describe('createApp (#963)', () => {
  test('builds a working app with injected collaborators', async () => {
    const app = await createApp(
      testConfig(),
      stubFacilitator(),
      stubRateLimiter(),
      new MemoryCatalogStore(),
    );
    try {
      await app.ready();
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-type'].includes('application/json'), true);
    } finally {
      await app.close();
    }
  });
});

describe('createAssetDecimalsCache (#964)', () => {
  test('serves preloaded decimals, normalizes native aliases and rejects invalid asset IDs', async () => {
    let calls = 0;
    const cache = createAssetDecimalsCache({
      preloaded: new Map([
        ['native', 7],
        ['USD', 2],
      ]),
      rpcCall: async () => {
        calls++;
        throw new Error('must not be called');
      },
    });
    assert.equal(await cache.getDecimals('native'), 7);
    assert.equal(await cache.getDecimals('XLM'), 7);
    assert.equal(await cache.getDecimals('xlm'), 7);
    assert.equal(await cache.getDecimals('USD'), 2);
    assert.equal(calls, 0);
    await assert.rejects(() => cache.getDecimals('not-a-contract'), /Invalid asset contract ID/);
  });

  test('converts and validates decimal strings against preloaded precision', async () => {
    const cache = createAssetDecimalsCache({ preloaded: new Map([['USD', 2]]) });
    assert.equal(await cache.validateAmountPrecision('1.23', 'USD'), null);
    assert.match(await cache.validateAmountPrecision('1.234', 'USD'), /only supports 2/);
    assert.equal(await cache.toBaseUnits('1.23', 'USD'), '123');
    assert.equal(cache.fromBaseUnits('123', 2), '1.23');
  });
});

describe('createAuditLogger (#965)', () => {
  test('writes JSON lines with channel audit and deep-redacts secret-shaped fields without mutating input', () => {
    const lines = [];
    const audit = createAuditLogger({ write: line => lines.push(line) });
    const nested = {
      actor: 'ADMIN',
      paymentPayload: { secret: 'x' },
      token: 'abc',
      inner: { authorization: 'Bearer y', safe: 'keep' },
    };
    audit('settlement', nested);
    const record = JSON.parse(lines[0]);
    assert.equal(record.channel, 'audit');
    assert.equal(record.event, 'settlement');
    assert.equal(record.actor, 'ADMIN');
    assert.equal(record.token, '[redacted]');
    assert.equal(record.inner.authorization, '[redacted]');
    assert.equal(record.inner.safe, 'keep');
    assert.deepEqual(nested.token, 'abc');
    assert.equal(record.ts.endsWith('Z'), true);
  });

  test('handles cycles and prototype-shaped keys safely', () => {
    const lines = [];
    const audit = createAuditLogger({ write: line => lines.push(line) });
    const cyclic = { name: 'x' };
    cyclic.self = cyclic;
    audit('test', cyclic);
    const record = JSON.parse(lines[0]);
    assert.equal(record.self, '[circular]');
    const proto = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
    audit('proto', proto);
    const parsed = JSON.parse(lines[1]);
    assert.equal(parsed.ok, 1);
    assert.equal({}.polluted, undefined);
  });

  test('close() resolves with no file sink', async () => {
    const audit = createAuditLogger({ write: () => {} });
    await audit.close();
  });
});
