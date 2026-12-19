import { TESTNET } from '../config.js';
import { matchTransactionToRecord } from './tx-match.js';

const DEFAULT_TESTNET_RPC = 'https://soroban-testnet.stellar.org';

/**
 * Maximum age (15 minutes) an unknown settlement without a transaction hash
 * may remain in 'unknown' before reconciliation marks it 'failed'.
 *
 * A record with no tx_hash can never be polled on-chain; aging it out once it
 * has outlived any plausible in-flight settle write stops it from sitting in
 * 'unknown' forever while giving recent writes a grace window.
 */
export const DEFAULT_HASHLESS_UNKNOWN_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Default JSON-RPC call helper for reconciliation.
 *
 * Bounded by AbortSignal.timeout under the house convention (see
 * facilitator.js, embeddings, readiness): a hung RPC errors into the sweep's
 * existing per-record warning instead of stalling unknown-settlement
 * resolution. Configurable via RECONCILIATION_RPC_TIMEOUT_MS (default 5s).
 */
async function defaultRpcCall(rpcUrl, body, timeoutMs = reconciliationRpcTimeoutMs()) {
  let res;
  try {
    res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`reconciliation rpc timed out after ${timeoutMs}ms`);
    }
    throw err;
  }
  if (!res.ok) throw new Error(`rpc http ${res.status}`);
  return await res.json();
}

function reconciliationRpcTimeoutMs() {
  const raw = Number(process.env.RECONCILIATION_RPC_TIMEOUT_MS ?? 5_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 5_000;
}

/**
 * Polls the network RPC to resolve settlements recorded in 'unknown' state (#10).
 *
 * Records without a `tx_hash` cannot be polled on-chain; they emit a warning
 * naming their `idempotency_key` and are marked `failed` once their age
 * (measured from `updated_at ?? created_at`) reaches `maxHashlessAgeMs`
 * (default 15 minutes; missing/invalid timestamps age out immediately).
 *
 * Records on a network with no configured RPC URL are skipped without falling
 * back to testnet, counted in `skipped`, and warned once per network per sweep.
 *
 * @param {object} store - settlement store instance
 * @param {object} [config] - resolved config
 * @param {object} [options]
 * @param {Function} [options.rpcCall] - injected rpc call function (tests)
 * @param {number} [options.maxHashlessAgeMs] - age threshold before a hashless unknown record is marked failed
 * @param {() => number} [options.now] - injectable clock (milliseconds)
 * @param {(msg: string) => void} [options.warn] - warning sink (defaults to console.warn)
 * @returns {Promise<{reconciled: number, skipped: number}>}
 */
export async function reconcileUnknownSettlements(
  store,
  config = {},
  {
    rpcCall,
    maxHashlessAgeMs = DEFAULT_HASHLESS_UNKNOWN_MAX_AGE_MS,
    now = () => Date.now(),
    warn = msg => console.warn(msg),
  } = {},
) {
  const call = rpcCall ?? defaultRpcCall;
  const unknownRecords = await store.listUnknown();
  if (!Array.isArray(unknownRecords) || unknownRecords.length === 0) {
    return { reconciled: 0, skipped: 0 };
  }

  let count = 0;
  let skipped = 0;
  const warnedUnconfiguredNetworks = new Set();

  for (const record of unknownRecords) {
    if (!record.tx_hash) {
      const timestamp = record.updated_at ?? record.created_at;
      const recordedMs = timestamp != null ? new Date(timestamp).getTime() : NaN;
      const ageMs = Number.isFinite(recordedMs) ? now() - recordedMs : Infinity;

      if (ageMs >= maxHashlessAgeMs) {
        warn(
          `[Reconciliation] Unknown settlement ${record.idempotency_key} has no tx_hash and exceeded max age (${maxHashlessAgeMs}ms); marking failed`,
        );
        try {
          await store.updateState(record.idempotency_key, 'failed', {
            tx_hash: null,
            error_reason: 'missing_tx_hash',
            error_message:
              'Unknown settlement had no transaction hash and exceeded reconciliation max age',
          });
          count++;
        } catch (err) {
          warn(
            `[Reconciliation] Failed to age out hashless settlement ${record.idempotency_key}: ${err.message}`,
          );
        }
      } else {
        warn(
          `[Reconciliation] Unknown settlement ${record.idempotency_key} has no tx_hash (age ${Math.max(0, Math.round(ageMs))}ms < ${maxHashlessAgeMs}ms); waiting before aging out`,
        );
        skipped++;
      }
      continue;
    }

    const netConfig = config?.perNetwork?.[record.network] ?? {};
    const rpcUrl = netConfig.rpcUrl ?? (record.network === TESTNET ? DEFAULT_TESTNET_RPC : null);
    if (!rpcUrl) {
      const networkLabel = record.network || '(unknown)';
      if (!warnedUnconfiguredNetworks.has(networkLabel)) {
        warnedUnconfiguredNetworks.add(networkLabel);
        warn(
          `[Reconciliation] Skipping unknown settlement(s) on network "${networkLabel}": no RPC URL configured`,
        );
      }
      skipped++;
      continue;
    }

    try {
      const res = await call(rpcUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: { hash: record.tx_hash },
      });

      const status = res?.result?.status;
      if (status === 'SUCCESS' && record.scheme === 'exact') {
        // SUCCESS only proves *a* transaction with this hash succeeded. Make
        // sure it is the payment this record describes before notifying (#872).
        // A missing envelope fails closed. Other schemes (e.g. pact) settle
        // through different transactions and keep the previous behaviour.
        const match = res.result.envelopeXdr
          ? matchTransactionToRecord(res.result.envelopeXdr, record)
          : { ok: false, field: 'envelope' };
        if (!match.ok) {
          warn(
            `[Reconciliation] Transaction ${record.tx_hash} for settlement ${record.idempotency_key} does not match the recorded payment (${match.field}); not settling`,
          );
          await store.updateState(record.idempotency_key, 'failed', {
            tx_hash: record.tx_hash,
            error_reason: 'transaction_mismatch',
            error_message: `On-chain transaction does not match the recorded payment (${match.field})`,
          });
          count++;
          continue;
        }
      }
      if (status === 'SUCCESS') {
        // This settlement was settled on-chain without a completed /settle
        // response, so no notification was ever emitted — enqueue one through
        // the same transactional outbox as the primary settle path (#123).
        // Without an outbox (in-memory store) this is a no-op, matching the
        // pre-outbox behaviour where reconciliation never notified.
        await store.settleAndEnqueue(
          record.idempotency_key,
          { tx_hash: record.tx_hash, error_reason: null, error_message: null },
          {
            type: 'settlement.completed',
            transaction: record.tx_hash,
            network: record.network,
            payer: record.payer,
            payTo: record.pay_to,
            amount: record.amount,
            asset: record.asset,
          },
        );
        count++;
      } else if (status === 'FAILED') {
        await store.updateState(record.idempotency_key, 'failed', {
          tx_hash: record.tx_hash,
          error_reason: 'transaction_failed',
          error_message: 'Transaction failed on chain',
        });
        count++;
      }
    } catch (err) {
      warn(`[Reconciliation] Failed to poll tx ${record.tx_hash}: ${err.message}`);
    }
  }

  return { reconciled: count, skipped };
}

/**
 * Starts periodic background reconciliation loop.
 */
export function startReconciliationLoop(
  store,
  config,
  { intervalMs = 30_000, rpcCall, maxHashlessAgeMs, now, warn } = {},
) {
  // Single-flight: a sweep that takes longer than `intervalMs` (easy with a
  // backlog of unknown settlements, each costing one 5s RPC call) must not
  // overlap the next tick — overlapping sweeps double Soroban RPC traffic and
  // race store.updateState. Ticks that arrive while one is running are
  // skipped; the next interval retries.
  let inFlight = false;
  let currentSweep = null;
  let stopped = false;

  const runSweep = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    const sweep = reconcileUnknownSettlements(store, config, {
      rpcCall,
      maxHashlessAgeMs,
      now,
      warn,
    })
      .catch(err => {
        console.warn(`[Reconciliation] Loop error: ${err.message}`);
      })
      .finally(() => {
        inFlight = false;
      });
    currentSweep = sweep;
    try {
      await sweep;
    } finally {
      if (currentSweep === sweep) currentSweep = null;
    }
  };

  const timer = globalThis.setInterval(() => {
    runSweep();
  }, intervalMs);
  timer.unref?.();

  return {
    stop: async () => {
      stopped = true;
      globalThis.clearInterval(timer);
      const pending = currentSweep;
      if (pending) await pending;
    },
  };
}

export { defaultRpcCall };
