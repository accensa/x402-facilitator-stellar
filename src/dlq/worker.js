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
 * @param {object} options
 * @param {import('./store.js').DeadLetterStore} options.dlq
 * @param {object} row - a row from claimDue()/get(), carrying id and payload
 * @param {(record: object) => Promise<unknown>} options.publish
 * @param {object} [options.retryOptions] - maxDlqAttempts/baseBackoffMs, see markRetryFailed
 * @param {boolean} [options.isManual=false] - operator replay: do not touch the retry budget
 * @returns {Promise<{delivered: boolean, error?: string}>}
 */
export async function attemptRedelivery({
  dlq,
  row,
  publish,
  retryOptions,
  isManual = false,
} = {}) {
  try {
    await publish(row.payload);
    await dlq.markResolved(row.id);
    return { delivered: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isManual) {
      return { delivered: false, error: message };
    }
    await dlq.markRetryFailed(row.id, message, retryOptions);
    return { delivered: false, error: message };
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
 * @returns {Promise<{claimed: number, resolved: number, failed: number, deferred: number, depth: {pending: number, exhausted: number, resolved: number, discarded: number}|null}>}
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
    return { claimed: 0, resolved: 0, failed: 0, deferred: 0, depth: null };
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
    });
    const deliveryDuration = now() - deliveryStart;
    if (deliveryDuration > maxDeliveryMs) {
      maxDeliveryMs = deliveryDuration;
    }

    if (result.delivered) {
      resolved++;
    } else {
      failed++;
      log(
        `[DLQ] retry failed for message ${row.message_id} (attempt ${row.dlq_attempts + 1}/${maxDlqAttempts}): ${result.error}`,
      );
    }
  }

  const depth = await dlq.countByStatus().catch(() => null);
  return { claimed: rows.length, resolved, failed, deferred, depth };
}

/**
 * Starts the periodic DLQ worker. Also owns the depth-alert check (#DLQ):
 * when `pending + exhausted` crosses `alertThreshold`, `onAlert` fires — at
 * most once per breach (it resets once depth drops back under threshold) so a
 * stuck queue does not spam the sink every poll interval.
 *
 * @param {object} options - same as pollDlqOnce, plus:
 * @param {number} [options.intervalMs]
 * @param {number} [options.alertThreshold] - 0 disables the check
 * @param {(depth: {pending: number, exhausted: number}) => void} [options.onAlert]
 * @param {(gauge: {status: string, value: number}) => void} [options.onDepth] - metrics sink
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

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const { depth } = await pollDlqOnce(pollOptions);
      if (!depth) return;

      onDepth?.({ status: 'pending', value: depth.pending });
      onDepth?.({ status: 'exhausted', value: depth.exhausted });

      if (alertThreshold > 0) {
        const actionable = depth.pending + depth.exhausted;
        if (actionable > alertThreshold && !alerting) {
          alerting = true;
          onAlert(depth);
        } else if (actionable <= alertThreshold) {
          alerting = false;
        }
      }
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
