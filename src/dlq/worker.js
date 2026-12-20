/**
 * DLQ retry worker.
 *
 * A message here already exhausted its original delivery budget (see
 * src/webhooks/dispatcher.js and src/outbox/worker.js), so this runs a
 * second, slower, independent backoff schedule against the same receiver —
 * useful for the outage-that-eventually-clears case without operator
 * involvement, while `DLQ_MAX_RETRY_ATTEMPTS` bounds how long it tries before
 * requiring a human (`exhausted`, see the operator API in src/dlq/routes.js).
 *
 * Shaped identically to src/outbox/worker.js on purpose: same claim/publish/
 * mark cycle, same plain-interval runner, so the two are recognisably one
 * pattern applied twice rather than two designs.
 */

/**
 * Per-store set of dead-letter row IDs whose `publish(row.payload)` already
 * succeeded but whose `markResolved(row.id)` threw. Keyed by store instance
 * via WeakMap so each store gets isolated in-memory bookkeeping without
 * leaking memory when a store is discarded.
 *
 * When a subsequent attempt sees an ID in this set, it skips `publish` and
 * retries only `markResolved`, preventing duplicate delivery of an already-
 * accepted event (#875).
 */
const pendingResolveByStore = new WeakMap();

function getPendingResolveSet(dlq) {
  if (!dlq || (typeof dlq !== 'object' && typeof dlq !== 'function')) {
    return null;
  }
  let set = pendingResolveByStore.get(dlq);
  if (!set) {
    set = new Set();
    pendingResolveByStore.set(dlq, set);
  }
  return set;
}

/**
 * Attempts one redelivery of a dead-lettered record. Shared by the background
 * poll loop and the operator API's manual "replay now" action.
 *
 * The two callers are deliberately not identical on failure: an automated
 * retry consumes the message's retry budget (`markRetryFailed` increments
 * `dlq_attempts` and schedules the next backoff), while an operator-initiated
 * replay is an out-of-band probe that must not advance that budget. A manual
 * failure therefore leaves `dlq_attempts`, `next_retry_at` and `status`
 * untouched, so repeated replays cannot drive a near-limit message into
 * `exhausted` and the scheduled worker still owns the automated backoff.
 *
 * Publish failure and resolution bookkeeping failure are kept separate: once
 * `publish` returns, a failing `markResolved` records the row ID in memory,
 * logs a warning, and avoids calling `markRetryFailed`. Later attempts for
 * that row retry only `markResolved` without publishing again.
 *
 * @param {object} options
 * @param {import('./store.js').DeadLetterStore} options.dlq
 * @param {object} row - a row from claimDue()/get(), carrying id and payload
 * @param {(record: object) => Promise<unknown>} options.publish
 * @param {object} [options.retryOptions] - maxDlqAttempts/baseBackoffMs, see markRetryFailed
 * @param {boolean} [options.isManual=false] - operator replay: do not touch the retry budget
 * @param {(msg: string) => void} [options.log]
 * @returns {Promise<{delivered: boolean, resolved?: boolean, error?: string}>}
 */
export async function attemptRedelivery({
  dlq,
  row,
  publish,
  retryOptions,
  isManual = false,
  log = () => {},
} = {}) {
  const pendingResolve = getPendingResolveSet(dlq);
  const alreadyPublished = row?.id !== undefined && Boolean(pendingResolve?.has(row.id));
  let published = alreadyPublished;

  try {
    if (!published) {
      await publish(row.payload);
      published = true;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isManual) {
      return { delivered: false, error: message };
    }
    await dlq.markRetryFailed(row.id, message, retryOptions);
    return { delivered: false, error: message };
  }

  try {
    await dlq.markResolved(row.id);
    if (row?.id !== undefined) {
      pendingResolve?.delete(row.id);
    }
    return { delivered: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (row?.id !== undefined) {
      pendingResolve?.add(row.id);
    }
    log(
      `[DLQ] markResolved failed after publish for message ${row?.message_id ?? row?.id}; skipping retry-failure bookkeeping and will retry resolution only: ${message}`,
    );
    return { delivered: true, resolved: false, error: message };
  }
}

/**
 * Default per-poll claim limit and lease window.
 *
 * A smaller default batch (10 vs. 50) keeps normal redelivery well inside the
 * 60s lease even against a slow receiver, and `pollDlqOnce` also enforces a
 * per-batch time budget (50% of `leaseMs`, plus a remaining-lease guard against
 * the slowest observed delivery) so a slow batch stops before its lease can
 * expire and allow a second replica to re-claim in-flight rows.
 */
export const DEFAULT_DLQ_BATCH_SIZE = 10;
export const DEFAULT_DLQ_LEASE_MS = 60_000;

/**
 * Runs one poll/retry cycle, then reports the current depth so the caller can
 * drive the alert-threshold check and the metrics gauge off one query.
 *
 * @param {object} options
 * @param {import('./store.js').DeadLetterStore} options.dlq
 * @param {(record: object) => Promise<unknown>} options.publish
 * @param {number} [options.maxDlqAttempts]
 * @param {number} [options.baseBackoffMs]
 * @param {number} [options.batchSize]
 * @param {number} [options.leaseMs]
 * @param {(msg: string) => void} [options.log]
 * @param {() => number} [options.now] - injectable clock (milliseconds)
 * @returns {Promise<{claimed: number, resolved: number, failed: number, deferred: number, depth: {pending: number, exhausted: number, resolved: number, discarded: number} | null, pollFailed?: boolean, countError?: string}>}
 */
export async function pollDlqOnce({
  dlq,
  publish,
  maxDlqAttempts = 5,
  baseBackoffMs = 30_000,
  batchSize = DEFAULT_DLQ_BATCH_SIZE,
  leaseMs = DEFAULT_DLQ_LEASE_MS,
  log = () => {},
  now = () => Date.now(),
}) {
  const claimedAt = now();
  let rows;
  try {
    rows = await dlq.claimDue({ limit: batchSize, leaseMs });
  } catch (err) {
    log(`[DLQ] poll failed: ${err.message}`);
    return { claimed: 0, resolved: 0, failed: 0, deferred: 0, depth: null, pollFailed: true };
  }

  const batchBudgetMs = Math.floor(leaseMs * 0.5);
  let maxDeliveryMs = 0;
  let resolved = 0;
  let failed = 0;
  let deferred = 0;
  for (let i = 0; i < rows.length; i++) {
    if (i > 0) {
      const elapsed = now() - claimedAt;
      const remaining = leaseMs - elapsed;
      if (elapsed >= batchBudgetMs || remaining <= maxDeliveryMs) {
        deferred = rows.length - i;
        log(
          `[DLQ] lease budget reached after ${i}/${rows.length} rows (${elapsed}ms/${leaseMs}ms); deferring ${deferred} remaining row(s)`,
        );
        break;
      }
    }

    const row = rows[i];
    const deliveryStart = now();
    const result = await attemptRedelivery({
      dlq,
      row,
      publish,
      retryOptions: { maxDlqAttempts, baseBackoffMs },
      log,
    });
    const deliveryDuration = now() - deliveryStart;
    if (deliveryDuration > maxDeliveryMs) {
      maxDeliveryMs = deliveryDuration;
    }

    if (result.delivered) {
      if (result.resolved !== false) {
        resolved++;
      }
    } else {
      failed++;
      log(
        `[DLQ] retry failed for message ${row.message_id} (attempt ${row.dlq_attempts + 1}/${maxDlqAttempts}): ${result.error}`,
      );
    }
  }

  let depth = null;
  let countError = null;
  try {
    depth = await dlq.countByStatus();
  } catch (err) {
    countError = err instanceof Error ? err.message : String(err);
  }
  return {
    claimed: rows.length,
    resolved,
    failed,
    deferred,
    depth,
    ...(countError ? { countError } : {}),
  };
}

/**
 * Starts the periodic DLQ worker. Also owns the depth-alert check (#DLQ):
 * when `pending + exhausted` crosses `alertThreshold`, `onAlert` fires — at
 * most once per breach (it resets once depth drops back under threshold) so a
 * stuck queue does not spam the sink every poll interval.
 *
 * When `countByStatus` fails on a tick where `claimDue` succeeded, the worker
 * logs one warning for the count outage, marks the depth gauge stale
 * (`{ status, value: NaN, stale: true }`), and keeps evaluating the alert
 * threshold against the last known depth (#876).
 *
 * @param {object} options - same as pollDlqOnce, plus:
 * @param {number} [options.intervalMs]
 * @param {number} [options.alertThreshold] - 0 disables the check
 * @param {(depth: {pending: number, exhausted: number}) => void} [options.onAlert]
 * @param {(gauge: {status: string, value: number, stale?: boolean}) => void} [options.onDepth] - metrics sink
 */
export function startDlqWorker({
  intervalMs = 10_000,
  alertThreshold = 0,
  onAlert = depth =>
    console.warn(
      `[DLQ] ALERT: depth ${depth.pending + depth.exhausted} exceeds threshold (pending=${depth.pending}, exhausted=${depth.exhausted})`,
    ),
  onDepth = null,
  ...pollOptions
}) {
  let timer = null;
  let running = false;
  let stopped = false;
  let inFlight = false;
  let alerting = false;
  let lastKnownDepth = null;
  let countFailed = false;

  const checkThreshold = depth => {
    if (alertThreshold <= 0 || !depth) return;
    const actionable = depth.pending + depth.exhausted;
    if (actionable > alertThreshold && !alerting) {
      alerting = true;
      onAlert(depth);
    } else if (actionable <= alertThreshold) {
      alerting = false;
    }
  };

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const { depth, pollFailed, countError } = await pollDlqOnce(pollOptions);
      if (pollFailed) return;

      if (depth) {
        lastKnownDepth = depth;
        countFailed = false;
        onDepth?.({ status: 'pending', value: depth.pending });
        onDepth?.({ status: 'exhausted', value: depth.exhausted });
        checkThreshold(depth);
        return;
      }

      if (!countFailed) {
        countFailed = true;
        pollOptions.log?.(
          `[DLQ] depth count failed: ${countError ?? 'unknown error'}; gauge marked stale`,
        );
      }

      onDepth?.({ status: 'pending', value: NaN, stale: true });
      onDepth?.({ status: 'exhausted', value: NaN, stale: true });
      checkThreshold(lastKnownDepth);
    } catch (err) {
      pollOptions.log?.(`[DLQ] loop error: ${err.message}`);
    } finally {
      inFlight = false;
    }
  };

  return {
    start() {
      if (running || stopped) return this;
      running = true;
      timer = globalThis.setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      return this;
    },
    async stop() {
      stopped = true;
      running = false;
      if (timer) globalThis.clearInterval(timer);
      timer = null;
    },
    /** Runs one cycle immediately — also what tests drive. */
    tick,
  };
}
