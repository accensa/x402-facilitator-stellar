import { Address, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { getNetworkPassphrase } from '@x402/stellar';

/**
 * Check that an on-chain transaction is the payment a settlement record
 * describes (#872).
 *
 * Reconciliation used to treat getTransaction `SUCCESS` as proof that the
 * recorded settlement happened. That only proves some transaction with that
 * hash succeeded. This decodes the envelope and compares the single SAC
 * `transfer(from, to, amount)` invocation with the fields saved at /settle
 * time: contract (asset), payer, payee and amount.
 *
 * Only the fields the record actually holds are compared; a null/undefined
 * recorded field is skipped, because the record is written from a loosely
 * validated request body and some requests omit them.
 *
 * @param {string} envelopeXdr  base64 envelope from getTransaction
 * @param {{asset?: string|null, payer?: string|null, pay_to?: string|null,
 *          amount?: string|null, network?: string}} record
 * @returns {{ok: true} | {ok: false, field: string}}
 */
export function matchTransactionToRecord(envelopeXdr, record) {
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(envelopeXdr, getNetworkPassphrase(record.network));
    if (tx.innerTransaction) tx = tx.innerTransaction;
  } catch {
    return { ok: false, field: 'envelope' };
  }

  if (tx.operations.length !== 1) return { ok: false, field: 'operations' };
  const op = tx.operations[0];
  if (op.type !== 'invokeHostFunction') return { ok: false, field: 'operation' };
  const func = op.func;
  if (!func || func.switch().name !== 'hostFunctionTypeInvokeContract') {
    return { ok: false, field: 'operation' };
  }

  const invoke = func.invokeContract();
  if (invoke.functionName().toString() !== 'transfer') return { ok: false, field: 'function' };

  const args = invoke.args();
  if (args.length !== 3) return { ok: false, field: 'arguments' };

  let contract;
  let from;
  let to;
  let amount;
  try {
    contract = Address.fromScAddress(invoke.contractAddress()).toString();
    [from, to, amount] = args.map(a => scValToNative(a));
    amount = BigInt(amount);
  } catch {
    return { ok: false, field: 'arguments' };
  }

  if (record.asset != null && contract !== record.asset) return { ok: false, field: 'asset' };
  if (record.payer != null && from !== record.payer) return { ok: false, field: 'payer' };
  if (record.pay_to != null && to !== record.pay_to) return { ok: false, field: 'payTo' };
  if (record.amount != null) {
    let expected;
    try {
      expected = BigInt(record.amount);
    } catch {
      return { ok: false, field: 'amount' };
    }
    if (amount !== expected) return { ok: false, field: 'amount' };
  }
  return { ok: true };
}
