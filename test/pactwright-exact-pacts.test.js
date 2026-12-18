/**
 * @file pactwright-exact-pacts.test.js
 * @description Pactwright exact-refund pacts (src/pactwright/exact-pacts.js): a successful `exact`
 * settlement whose requirement carries a Pactwright pact id from the seller is recorded, and
 * GET /pactwright/exact-pacts pages through the records. Recording never affects the settlement.
 * Driven over HTTP through the real app, with the scheme stubbed as everywhere else in this suite.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { stubFacilitator, VALID_BODY, withApp } from './helpers/app.js';
import {
  MemoryExactPactStore,
  exactPactRecord,
  pageQuery,
  MAX_TERMS_BYTES,
} from '../src/pactwright/exact-pacts.js';

const PACT = 'ab'.repeat(32);
const pactBody = (
  pactwright = {
    pactId: PACT,
    nonce: '7',
    conditionHash: 'cd'.repeat(32),
    condition: { kind: 'http.ok' },
  },
) => ({
  ...VALID_BODY,
  paymentRequirements: { ...VALID_BODY.paymentRequirements, extra: { pactwright } },
});
const payer = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO';
const settling = (success = true) =>
  stubFacilitator({
    settle: async (_p, requirements) =>
      success
        ? { success: true, transaction: 'ef'.repeat(32), network: requirements.network, payer }
        : {
            success: false,
            errorReason: 'insufficient_funds',
            transaction: '',
            network: requirements.network,
          },
  });

describe('exactPactRecord', () => {
  test('keeps what the seller said beside what was settled', () => {
    const row = exactPactRecord(pactBody().paymentRequirements, {
      success: true,
      transaction: 'ef'.repeat(32),
      payer,
    });
    assert.deepEqual(
      {
        pactId: row.pactId,
        payer: row.payer,
        payTo: row.payTo,
        amount: row.amount,
        txHash: row.txHash,
        nonce: row.pactwright.nonce,
      },
      {
        pactId: PACT,
        payer,
        payTo: VALID_BODY.paymentRequirements.payTo,
        amount: '1000',
        txHash: 'ef'.repeat(32),
        nonce: '7',
      },
    );
  });

  test('records nothing without a pact id, for a failed or non-exact settlement, or for oversized terms', () => {
    const ok = { success: true, transaction: 'ef'.repeat(32), payer };
    assert.equal(exactPactRecord(VALID_BODY.paymentRequirements, ok), null);
    assert.equal(exactPactRecord(pactBody({ pactId: 'not-hex' }).paymentRequirements, ok), null);
    assert.equal(exactPactRecord(pactBody().paymentRequirements, { success: false }), null);
    assert.equal(exactPactRecord({ ...pactBody().paymentRequirements, scheme: 'pact' }, ok), null);
    assert.equal(
      exactPactRecord(
        pactBody({ pactId: PACT, pad: 'x'.repeat(MAX_TERMS_BYTES) }).paymentRequirements,
        ok,
      ),
      null,
    );
  });

  test('pages: after and limit are checked', () => {
    assert.deepEqual(pageQuery({}), { after: 0, limit: 100 });
    assert.ok(pageQuery({ after: '-1' }).error);
    assert.ok(pageQuery({ limit: '0' }).error);
    assert.ok(pageQuery({ limit: '201' }).error);
  });
});

describe('POST /settle records a Pactwright pact', () => {
  test('a settled pact is listed once, even when its settlement is replayed', async () => {
    const store = new MemoryExactPactStore();
    await withApp({ facilitator: settling(), extras: { exactPactStore: store } }, async app => {
      const res = await app.post('/settle', pactBody());
      assert.equal(res.status, 200);
      await app.post('/settle', pactBody());
      const list = await (await app.get('/pactwright/exact-pacts')).json();
      assert.equal(list.items.length, 1);
      assert.equal(list.items[0].pactId, PACT);
      assert.equal(list.items[0].cursor, 1);
      assert.equal(list.next, null);
    });
  });

  test('a failed settlement and a payment without a pact id record nothing', async () => {
    const store = new MemoryExactPactStore();
    await withApp(
      { facilitator: settling(false), extras: { exactPactStore: store } },
      async app => {
        await app.post('/settle', pactBody());
      },
    );
    await withApp({ facilitator: settling(), extras: { exactPactStore: store } }, async app => {
      await app.post('/settle', VALID_BODY);
      assert.deepEqual((await (await app.get('/pactwright/exact-pacts')).json()).items, []);
    });
  });

  test('a store that fails never fails the settlement', async () => {
    const broken = {
      record: async () => {
        throw new Error('disk full');
      },
      list: async () => {
        throw new Error('down');
      },
    };
    const errors = [];
    const original = console.error;
    console.error = m => errors.push(String(m));
    try {
      await withApp({ facilitator: settling(), extras: { exactPactStore: broken } }, async app => {
        const res = await app.post('/settle', pactBody());
        assert.equal(res.status, 200);
        assert.equal((await res.json()).success, true);
        assert.equal((await app.get('/pactwright/exact-pacts')).status, 503);
      });
    } finally {
      console.error = original;
    }
    assert.ok(errors.some(e => e.includes('not recorded: ')));
  });

  test('pages through in order, and refuses a bad query', async () => {
    const store = new MemoryExactPactStore();
    for (let i = 0; i < 3; i++)
      await store.record({
        ...exactPactRecord(pactBody({ pactId: String(i).repeat(64) }).paymentRequirements, {
          success: true,
          transaction: 'ef'.repeat(32),
          payer,
        }),
      });
    await withApp({ extras: { exactPactStore: store } }, async app => {
      const first = await (await app.get('/pactwright/exact-pacts?limit=2')).json();
      assert.deepEqual(
        first.items.map(i => i.cursor),
        [1, 2],
      );
      assert.equal(first.next, 2);
      const rest = await (
        await app.get(`/pactwright/exact-pacts?after=${first.next}&limit=2`)
      ).json();
      assert.deepEqual(
        rest.items.map(i => i.cursor),
        [3],
      );
      assert.equal(rest.next, null);
      assert.equal((await app.get('/pactwright/exact-pacts?limit=abc')).status, 400);
    });
  });
});
