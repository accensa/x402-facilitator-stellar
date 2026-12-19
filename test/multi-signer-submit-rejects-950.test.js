/**
 * submitMultiSignerEnvelope settles its promise with the submit outcome (#950).
 *
 * The call site awaits `submit` on a completed envelope. A caller that awaits
 * the result must see a rejection when the network refused the envelope, never
 * a resolved error object that reads as success. The function carries no
 * try/catch, so the rejection is the submit's own error, untouched; these tests
 * pin that so a later "log and return" wrapper cannot reintroduce the bug.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMultiSignerEngine } from '../src/multi-signer.js';
import { submitMultiSignerEnvelope } from '../src/facilitator.js';

function completeEngine(id = 'env-950') {
  const engine = createMultiSignerEngine({ threshold: 2 });
  engine.createEnvelope({ id, transactionXdr: 'AAAA submit tx', threshold: 2 });
  engine.addSignature(id, { signer: 'cosigner-a', signature: 'sig-a' });
  engine.addSignature(id, { signer: 'cosigner-b', signature: 'sig-b' });
  assert.equal(engine.isComplete(id), true);
  return engine;
}

describe('submitMultiSignerEnvelope failure handling (#950)', () => {
  test('a submit that rejects rejects the promise with that same error', async () => {
    const engine = completeEngine();
    const refused = new Error('tx_bad_seq');
    await assert.rejects(
      submitMultiSignerEnvelope(engine, 'env-950', async () => {
        throw refused;
      }),
      err => {
        assert.equal(err, refused, 'the submit error itself, not a copy or a wrapper');
        return true;
      },
    );
  });

  test('a submit that throws before its first await also rejects, not throws', async () => {
    const engine = completeEngine();
    const refused = new Error('sync failure');
    const pending = submitMultiSignerEnvelope(engine, 'env-950', () => {
      throw refused;
    });
    assert.ok(pending instanceof Promise, 'the call itself must not throw');
    await assert.rejects(pending, refused);
  });

  test('a successful submit still resolves with its result', async () => {
    const engine = completeEngine();
    const result = await submitMultiSignerEnvelope(engine, 'env-950', async () => ({
      hash: 'cafe',
    }));
    assert.deepEqual(result, { hash: 'cafe' });
  });

  test('a failed submit leaves the envelope complete, so the caller can retry', async () => {
    const engine = completeEngine();
    await assert.rejects(
      submitMultiSignerEnvelope(engine, 'env-950', async () => {
        throw new Error('network down');
      }),
      /network down/,
    );
    assert.equal(engine.isComplete('env-950'), true);
    const retried = await submitMultiSignerEnvelope(engine, 'env-950', async env => ({
      hash: 'retry-ok',
      signers: env.signatures.length,
    }));
    assert.deepEqual(retried, { hash: 'retry-ok', signers: 2 });
  });

  test('an unmet threshold still rejects before submit is ever called', async () => {
    const engine = createMultiSignerEngine({ threshold: 2 });
    engine.createEnvelope({ id: 'env-short', transactionXdr: 'AAAA short tx', threshold: 2 });
    engine.addSignature('env-short', { signer: 'cosigner-a', signature: 'sig-a' });
    let called = false;
    await assert.rejects(
      submitMultiSignerEnvelope(engine, 'env-short', async () => {
        called = true;
      }),
    );
    assert.equal(called, false);
  });
});
