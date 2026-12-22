import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMultiSignerEngine } from '../src/multi-signer.js';

// requestSignatures collects with Promise.allSettled (#935): one endpoint that throws,
// however it throws, becomes that endpoint's { ok: false } result, and every other
// endpoint's result is still returned in endpoint order with the same shape.

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

function engineWith(handlers, envelope = {}) {
  const engine = createMultiSignerEngine({
    threshold: 2,
    fetchImpl: async endpoint => handlers[endpoint](),
  });
  engine.createEnvelope({ id: 'env', transactionXdr: 'AAAA tx', ...envelope });
  return engine;
}

describe('requestSignatures settles every endpoint (#935)', () => {
  test('a fetch that rejects with undefined does not reject the call', async () => {
    const engine = engineWith({
      a: async () => okResponse({ signer: 'cosigner-a', signature: 'sig-a' }),
      b: () => Promise.reject(undefined),
      c: async () => okResponse({ signer: 'cosigner-c', signature: 'sig-c' }),
    });

    const results = await engine.requestSignatures('env', { endpoints: ['a', 'b', 'c'] });

    assert.deepEqual(results, [
      { endpoint: 'a', ok: true, signer: 'cosigner-a', collected: 1 },
      { endpoint: 'b', ok: false, error: 'undefined' },
      { endpoint: 'c', ok: true, signer: 'cosigner-c', collected: 2 },
    ]);
    assert.equal(engine.isComplete('env'), true);
  });

  test('a fetch that throws a non-Error value is reported, not rethrown', async () => {
    const engine = engineWith({
      a: () => {
        throw null;
      },
      b: () => {
        throw 'socket hang up';
      },
      c: () => {
        throw { message: 'plain object' };
      },
    });

    const results = await engine.requestSignatures('env', { endpoints: ['a', 'b', 'c'] });

    assert.deepEqual(results, [
      { endpoint: 'a', ok: false, error: 'null' },
      { endpoint: 'b', ok: false, error: 'socket hang up' },
      { endpoint: 'c', ok: false, error: 'plain object' },
    ]);
  });

  test('an unauthorized signer fails its own endpoint and the others still count', async () => {
    const engine = engineWith(
      {
        a: async () => okResponse({ signer: 'cosigner-a', signature: 'sig-a' }),
        rogue: async () => okResponse({ signer: 'intruder', signature: 'sig-x' }),
        b: async () => okResponse({ signer: 'cosigner-b', signature: 'sig-b' }),
      },
      { requiredSigners: ['cosigner-a', 'cosigner-b'] },
    );

    const results = await engine.requestSignatures('env', { endpoints: ['a', 'rogue', 'b'] });

    assert.deepEqual(results, [
      { endpoint: 'a', ok: true, signer: 'cosigner-a', collected: 1 },
      {
        endpoint: 'rogue',
        ok: false,
        error: 'signer "intruder" is not an authorized co-signer for "env"',
      },
      { endpoint: 'b', ok: true, signer: 'cosigner-b', collected: 2 },
    ]);
    assert.equal(engine.getEnvelope('env').collected, 2);
  });

  test('every endpoint throwing still resolves, one failed result each', async () => {
    const engine = engineWith({
      a: () => Promise.reject(new Error('ECONNREFUSED')),
      b: () => Promise.reject(undefined),
    });

    const results = await engine.requestSignatures('env', { endpoints: ['a', 'b'] });

    assert.deepEqual(results, [
      { endpoint: 'a', ok: false, error: 'ECONNREFUSED' },
      { endpoint: 'b', ok: false, error: 'undefined' },
    ]);
    assert.equal(engine.isComplete('env'), false);
    assert.equal(engine.getEnvelope('env').collected, 0);
  });

  test('no endpoints resolves to an empty list', async () => {
    const engine = engineWith({});
    assert.deepEqual(await engine.requestSignatures('env', { endpoints: [] }), []);
  });
});
