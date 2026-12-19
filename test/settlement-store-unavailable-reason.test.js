/**
 * `settlement_store_unavailable` is a documented reason (#892).
 *
 * A settlement store outage answers `/settle` with 503. The code was set on
 * the store's error but appeared in no reason list and not in the spec, and
 * the transport's error handler replaced it with `internal_error`, so a
 * client could not tell a retryable dependency failure from an internal one.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { LOCAL_REASONS } from '../src/reasons.js';
import { MemorySettlementStore } from '../src/store/index.js';
import { StoreUnavailableError } from '../src/store/postgres.js';
import { serve, VALID_BODY } from './helpers/app.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CODE = 'settlement_store_unavailable';

/** A settlement store whose reads fail the way the Postgres store's do. */
function unreadableStore() {
  const store = new MemorySettlementStore();
  store.get = async () => {
    throw new StoreUnavailableError('Settlement store unavailable while reading "k": down');
  };
  return store;
}

describe('settlement_store_unavailable (#892)', () => {
  test('the reason list has it, and the sentence says a retry is safe', () => {
    const sentence = LOCAL_REASONS[CODE];
    assert.equal(typeof sentence, 'string');
    assert.match(sentence, /before anything was submitted/);
    assert.match(sentence, /retrying with the same Idempotency-Key is safe/);
  });

  test('the spec names it on the /settle 503', () => {
    const spec = loadYaml(readFileSync(join(ROOT, 'openapi.yaml'), 'utf8'));
    const unavailable = spec.paths['/settle'].post.responses['503'];
    assert.ok(unavailable, '/settle must declare a 503 response');
    assert.match(unavailable.description, /settlement_store_unavailable/);
    assert.match(unavailable.description, /retry is safe/i);
    const example = Object.values(unavailable.content['application/json'].examples)[0].value;
    assert.equal(example.errorReason, CODE);
  });

  test('/settle answers a store outage with 503 and that reason', async () => {
    let submitted = false;
    const app = await serve({
      facilitator: {
        verify: async () => ({ isValid: true }),
        settle: async () => {
          submitted = true;
          return { success: true, transaction: 'tx', network: 'stellar:testnet' };
        },
      },
      extras: { settlementStore: unreadableStore() },
    });
    try {
      const res = await app.post('/settle', VALID_BODY);
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.errorReason, CODE);
      assert.ok(LOCAL_REASONS[body.errorReason], 'the emitted reason is a listed one');
      assert.equal(submitted, false, 'nothing reaches the network, so a retry is safe');
    } finally {
      await app.close();
    }
  });

  test('a bare 503 claim without the store code is still internal_error', async () => {
    const store = new MemorySettlementStore();
    store.get = async () => {
      const err = new Error('other');
      err.statusCode = 503;
      throw err;
    };
    const app = await serve({ extras: { settlementStore: store } });
    try {
      const res = await app.post('/settle', VALID_BODY);
      assert.equal(res.status, 503);
      assert.equal((await res.json()).errorReason, 'internal_error');
    } finally {
      await app.close();
    }
  });
});
