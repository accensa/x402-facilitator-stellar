/**
 * Reconciliation handling for hashless unknown settlements (#866) and
 * unconfigured networks (#867).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HASHLESS_UNKNOWN_MAX_AGE_MS,
  reconcileUnknownSettlements,
} from '../src/store/reconciliation.js';
import { MemorySettlementStore } from '../src/store/memory.js';

describe('reconcileUnknownSettlements: hashless unknown records (#866)', () => {
  test('warns with idempotency_key and skips while younger than maxHashlessAgeMs', async () => {
    const store = new MemorySettlementStore();
    await store.save({
      idempotency_key: 'no-hash-young',
      network: 'stellar:testnet',
      scheme: 'exact-stellar',
    });
    await store.updateState('no-hash-young', 'unknown', {
      error_reason: 'submitted_outcome_unknown',
    });

    const warnings = [];
    let rpcCalls = 0;
    const rec = await store.get('no-hash-young');
    const recordedMs = new Date(rec.updated_at).getTime();

    const res = await reconcileUnknownSettlements(
      store,
      {},
      {
        rpcCall: async () => {
          rpcCalls++;
          return { result: { status: 'NOT_FOUND' } };
        },
        maxHashlessAgeMs: DEFAULT_HASHLESS_UNKNOWN_MAX_AGE_MS,
        now: () => recordedMs + 1_000,
        warn: msg => warnings.push(msg),
      },
    );

    assert.equal(rpcCalls, 0, 'hashless record must not trigger an RPC call');
    assert.equal(res.reconciled, 0);
    assert.equal(res.skipped, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /no-hash-young/);
    assert.equal((await store.get('no-hash-young')).state, 'unknown');
  });

  test('warns with idempotency_key and marks failed once maxHashlessAgeMs has elapsed', async () => {
    const store = new MemorySettlementStore();
    await store.save({
      idempotency_key: 'no-hash-expired',
      network: 'stellar:testnet',
      scheme: 'exact-stellar',
    });
    await store.updateState('no-hash-expired', 'unknown', {
      error_reason: 'submitted_outcome_unknown',
    });

    const warnings = [];
    let rpcCalls = 0;
    const rec = await store.get('no-hash-expired');
    const recordedMs = new Date(rec.updated_at).getTime();

    const res = await reconcileUnknownSettlements(
      store,
      {},
      {
        rpcCall: async () => {
          rpcCalls++;
          return { result: { status: 'NOT_FOUND' } };
        },
        maxHashlessAgeMs: DEFAULT_HASHLESS_UNKNOWN_MAX_AGE_MS,
        now: () => recordedMs + DEFAULT_HASHLESS_UNKNOWN_MAX_AGE_MS,
        warn: msg => warnings.push(msg),
      },
    );

    assert.equal(rpcCalls, 0);
    assert.equal(res.reconciled, 1);
    assert.equal(res.skipped, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /no-hash-expired/);

    const updated = await store.get('no-hash-expired');
    assert.equal(updated.state, 'failed');
    assert.equal(updated.tx_hash, null);
    assert.equal(updated.error_reason, 'missing_tx_hash');
  });

  test('per-record try/catch isolates store.updateState failure when aging out', async () => {
    const updatedKeys = [];
    const store = {
      listUnknown: async () => [
        {
          idempotency_key: 'no-hash-broken',
          network: 'stellar:testnet',
          tx_hash: null,
          updated_at: '2026-01-01T00:00:00.000Z',
        },
        {
          idempotency_key: 'no-hash-ok',
          network: 'stellar:testnet',
          tx_hash: null,
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      updateState: async (key, state, details) => {
        if (key === 'no-hash-broken') throw new Error('db write failed');
        updatedKeys.push({ key, state, details });
      },
    };

    const warnings = [];
    const res = await reconcileUnknownSettlements(
      store,
      {},
      {
        now: () => new Date('2026-01-01T01:00:00.000Z').getTime(),
        warn: msg => warnings.push(msg),
      },
    );

    assert.equal(res.reconciled, 1);
    assert.equal(updatedKeys.length, 1);
    assert.equal(updatedKeys[0].key, 'no-hash-ok');
    assert.equal(updatedKeys[0].state, 'failed');
    assert.ok(
      warnings.some(w => w.includes('no-hash-broken') && w.includes('db write failed')),
      'failed updateState must be warned without aborting the sweep',
    );
  });
});

describe('reconcileUnknownSettlements: unconfigured networks (#867)', () => {
  test('warns once per network per sweep, counts skipped records, and never falls back to testnet', async () => {
    const store = {
      listUnknown: async () => [
        {
          idempotency_key: 'pubnet-1',
          network: 'stellar:pubnet',
          tx_hash: 'tx_pubnet_1',
          state: 'unknown',
        },
        {
          idempotency_key: 'pubnet-2',
          network: 'stellar:pubnet',
          tx_hash: 'tx_pubnet_2',
          state: 'unknown',
        },
        {
          idempotency_key: 'futurenet-1',
          network: 'stellar:futurenet',
          tx_hash: 'tx_futurenet_1',
          state: 'unknown',
        },
      ],
    };

    const warnings = [];
    const rpcUrlsCalled = [];

    const res = await reconcileUnknownSettlements(
      store,
      { perNetwork: {} },
      {
        rpcCall: async url => {
          rpcUrlsCalled.push(url);
          return { result: { status: 'SUCCESS' } };
        },
        warn: msg => warnings.push(msg),
      },
    );

    assert.equal(rpcUrlsCalled.length, 0, 'must not fall back to testnet RPC for other networks');
    assert.equal(res.reconciled, 0);
    assert.equal(res.skipped, 3);
    assert.equal(warnings.length, 2, 'must warn once per distinct unconfigured network per sweep');
    assert.match(warnings[0], /stellar:pubnet/);
    assert.match(warnings[1], /stellar:futurenet/);
  });

  test('counts reconciled and skipped separately in a mixed sweep', async () => {
    const store = new MemorySettlementStore();
    await store.save({
      idempotency_key: 'testnet-ok',
      network: 'stellar:testnet',
      scheme: 'exact-stellar',
    });
    await store.updateState('testnet-ok', 'unknown', { tx_hash: 'tx_test_1' });

    await store.save({
      idempotency_key: 'pubnet-unconfigured',
      network: 'stellar:pubnet',
      scheme: 'exact-stellar',
    });
    await store.updateState('pubnet-unconfigured', 'unknown', { tx_hash: 'tx_pub_1' });

    const warnings = [];
    const rpcCalls = [];
    const res = await reconcileUnknownSettlements(
      store,
      { perNetwork: {} },
      {
        rpcCall: async (url, body) => {
          rpcCalls.push({ url, hash: body.params.hash });
          return { result: { status: 'SUCCESS' } };
        },
        warn: msg => warnings.push(msg),
      },
    );

    assert.equal(res.reconciled, 1);
    assert.equal(res.skipped, 1);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].hash, 'tx_test_1');
    assert.equal((await store.get('testnet-ok')).state, 'settled');
    assert.equal((await store.get('pubnet-unconfigured')).state, 'unknown');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /stellar:pubnet/);
  });
});
