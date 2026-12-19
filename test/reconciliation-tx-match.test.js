import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
} from '@stellar/stellar-sdk';
import { reconcileUnknownSettlements } from '../src/store/reconciliation.js';
import { matchTransactionToRecord } from '../src/store/tx-match.js';
import { MemorySettlementStore } from '../src/store/memory.js';

const NETWORK = 'stellar:testnet';
const ASSET = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER_ASSET = StrKey.encodeContract(Buffer.alloc(32, 2));
const PAYER = Keypair.random().publicKey();
const PAY_TO = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

function envelope({
  contract = ASSET,
  from = PAYER,
  to = PAY_TO,
  amount = 1000000n,
  fn = 'transfer',
} = {}) {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract,
        function: fn,
        args: [
          new Address(from).toScVal(),
          new Address(to).toScVal(),
          nativeToScVal(amount, { type: 'i128' }),
        ],
      }),
    )
    .setTimeout(30)
    .build();
  return tx.toXDR();
}

const RECORD = {
  network: NETWORK,
  asset: ASSET,
  payer: PAYER,
  pay_to: PAY_TO,
  amount: '1000000',
};

describe('matchTransactionToRecord (#872)', () => {
  test('accepts a transfer that matches the record', () => {
    assert.deepEqual(matchTransactionToRecord(envelope(), RECORD), { ok: true });
  });

  for (const [field, override] of [
    ['asset', { contract: OTHER_ASSET }],
    ['payer', { from: OTHER }],
    ['payTo', { to: OTHER }],
    ['amount', { amount: 1n }],
    ['function', { fn: 'approve' }],
  ]) {
    test(`rejects a mismatched ${field}`, () => {
      assert.deepEqual(matchTransactionToRecord(envelope(override), RECORD), {
        ok: false,
        field,
      });
    });
  }

  test('skips recorded fields that are null', () => {
    const sparse = { network: NETWORK, asset: null, payer: null, pay_to: PAY_TO, amount: null };
    assert.deepEqual(
      matchTransactionToRecord(
        envelope({ contract: OTHER_ASSET, from: OTHER, amount: 7n }),
        sparse,
      ),
      { ok: true },
    );
    assert.equal(matchTransactionToRecord(envelope({ to: OTHER }), sparse).field, 'payTo');
  });

  test('rejects an unparseable envelope', () => {
    assert.deepEqual(matchTransactionToRecord('not-xdr', RECORD), { ok: false, field: 'envelope' });
  });
});

describe('reconciliation verifies the transfer before settling (#872)', () => {
  async function run(result, scheme = 'exact') {
    const store = new MemorySettlementStore();
    await store.save({ idempotency_key: 'k1', scheme, ...RECORD });
    await store.updateState('k1', 'unknown', { tx_hash: 'abc' });
    const warnings = [];
    const res = await reconcileUnknownSettlements(
      store,
      { perNetwork: {} },
      { rpcCall: async () => ({ result }), warn: m => warnings.push(m) },
    );
    return { res, warnings, record: await store.get('k1') };
  }

  test('settles when the envelope matches', async () => {
    const { res, record } = await run({ status: 'SUCCESS', envelopeXdr: envelope() });
    assert.equal(res.reconciled, 1);
    assert.equal(record.state, 'settled');
  });

  for (const [name, override] of [
    ['amount', { amount: 1n }],
    ['payee', { to: OTHER }],
    ['payer', { from: OTHER }],
    ['asset', { contract: OTHER_ASSET }],
  ]) {
    test(`does not settle when the ${name} differs`, async () => {
      const { record, warnings } = await run({
        status: 'SUCCESS',
        envelopeXdr: envelope(override),
      });
      assert.equal(record.state, 'failed');
      assert.equal(record.error_reason, 'transaction_mismatch');
      assert.match(warnings[0], /k1/);
    });
  }

  test('fails closed when SUCCESS carries no envelope', async () => {
    const { record } = await run({ status: 'SUCCESS' });
    assert.equal(record.state, 'failed');
    assert.equal(record.error_reason, 'transaction_mismatch');
  });

  test('leaves other schemes on the previous behaviour', async () => {
    const { record } = await run({ status: 'SUCCESS' }, 'pact');
    assert.equal(record.state, 'settled');
  });
});
