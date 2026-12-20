/**
 * Outbox background worker (#123).
 *
 * Polls `outbox_events` for pending rows, publishes each through an injected
 * `publish(record)` function (the webhook dispatcher's Kafka producer or its
 * direct-delivery path), and marks the row published only after the publish
 * succeeded. A failure leaves the row pending (attempts++) for the next cycle
 * — at-least-once delivery with the database as the durability boundary, so a
 * crash at any point cannot lose a notification.
 *
 * Runs as a plain interval; the loop is kept deliberately dumb so it can be
 * embedded in the main process (server.js) or lifted into a separate process
 * later without changing the store contract.
 *
 * Publishing and bookkeeping are separate outcomes (#893). Once `publish`
 * resolves, a receiver has accepted the event; a database error on the
 * following `markPublished` must not send the row down the failure path,
 * because `markFailed` would schedule a second publish and a receiver that
 * credits a balance on `settlement.completed` would credit twice. Such a row
 * is remembered as "published, mark pending" (see `publishedUnmarked`) and,
 * when it is claimed again after its lease, only the mark is retried.
 */

/** Cap on remembered rows per store, so a store that never recovers cannot grow it without end. */
const MAX_UNMARKED = 10_000;

/**
 * The state kept between `publish` and `markPublished`, per outbox store: the
 * ids of rows whose publish succeeded but whose mark failed. It lives at module
 * level, keyed by the store object, so it outlasts one poll cycle (the row
 * comes back only after its claim lease expires) without changing the
 * `pollOutboxOnce` contract or the store. It is process memory: a crash between
 * the two calls still redelivers, which is the at-least-once floor the outbox
 * always had; this removes the redelivery a live worker used to cause itself.
 *
 * @type {WeakMap<object, Set<unknown>>}
 */
const publishedUnmarked = new WeakMap();

function unmarkedRowsFor(outbox) {
  let rows = publishedUnmarked.get(outbox);
  if (!rows) {
    rows = new Set();
    publishedUnmarked.set(outbox, rows);
  }
  return rows;
}

/**
 * Runs one poll/publish cycle.
 *
 * @param {object} options
 * @param {import('./store.js').OutboxStore} options.outbox
 * @param {(record: object) => Promise<unknown>} options.publish - must resolve
 *   only when the message is durably accepted; throw on failure
 * @param {number} [options.maxAttempts] - publish attempts before a row goes `failed`
 * @param {number} [options.batchSize]
 * @param {number} [options.leaseMs] - claim lease before a stuck row is re-claimed
 * @param {import('../dlq/store.js').DeadLetterStore} [options.dlq] - when given, a
 *   row that exhausts maxAttempts is also recorded as a dead letter (DLQ) so it
 *   surfaces in the operator API instead of sitting unreachable as `failed`
 * @param {(msg: string) => void} [options.log]
 * @param {() => Date} [options.now] - injectable clock
 * @returns {Promise<{claimed: number, published: number, failed: number}>}
 */
export async function pollOutboxOnce({
  outbox,
  publish,
  maxAttempts = 10,
  batchSize = 50,
  leaseMs = 60_000,
  dlq = null,
  log = () => {},
  now = () => new Date(),
}) {
  let rows;
  try {
    rows = await outbox.claimBatch({ limit: batchSize, leaseMs });
  } catch (err) {
    log(`[Outbox] poll failed: ${err.message}`);
    return { claimed: 0, published: 0, failed: 0 };
  }

  let published = 0;
  let failed = 0;
  const unmarked = unmarkedRowsFor(outbox);
  for (const row of rows) {
    if (unmarked.has(row.id)) {
      // Published in an earlier cycle; only the bookkeeping is outstanding.
      try {
        await outbox.markPublished(row.id);
        unmarked.delete(row.id);
      } catch (markErr) {
        log(
          `[Outbox] WARNING event ${row.event_id} was already published; markPublished failed again, not republishing: ${markErr.message}`,
        );
      }
      continue;
    }

    // The published record matches what the request-path enqueue used to emit
    // (`{ id, ...event, url, publishedAt }`) so receivers see no shape change.
    // Envelope fields come last so a payload key can never shadow them: the id
    // must be the outbox event id and publishedAt must be this publish's time.
    const record = {
      ...row.payload,
      id: row.event_id,
      publishedAt: now().toISOString(),
    };
    let delivered = false;
    try {
      await publish(record);
      delivered = true;
      await outbox.markPublished(row.id);
      published++;
    } catch (err) {
      if (delivered) {
        // The receiver has the event: count it published, and retry only the
        // mark when the row is claimed again. Never markFailed here.
        published++;
        if (unmarked.size >= MAX_UNMARKED) unmarked.delete(unmarked.values().next().value);
        unmarked.add(row.id);
        log(
          `[Outbox] WARNING event ${row.event_id} was published but markPublished failed; the mark will be retried without republishing: ${err.message}`,
        );
        continue;
      }
      failed++;
      let attempts = row.attempts + 1;
      let exhausted = false;
      let markSucceeded = false;
      try {
        const marked = await outbox.markFailed(row.id, err.message, maxAttempts);
        markSucceeded = true;
        if (typeof marked === 'number' && Number.isFinite(marked)) {
          attempts = marked;
        } else if (marked && typeof marked === 'object' && Number.isFinite(marked.attempts)) {
          attempts = marked.attempts;
        } else if (marked === null) {
          markSucceeded = false;
        }
        exhausted = markSucceeded && attempts >= maxAttempts;
      } catch (markErr) {
        log(`[Outbox] markFailed for event ${row.event_id} failed: ${markErr.message}`);
      }
      if (exhausted && dlq) {
        try {
          await dlq.insert({
            messageId: row.event_id,
            source: 'outbox',
            type: row.type,
            payload: record,
            error: err.message,
            deliveryAttempts: attempts,
          });
        } catch (dlqErr) {
          log(`[DLQ] insert for event ${row.event_id} failed: ${dlqErr.message}`);
        }
      }
      log(
        `[Outbox] publish failed for event ${row.event_id} (${Math.max(0, maxAttempts - attempts)} attempts left): ${err.message}`,
      );
    }
  }

  return { claimed: rows.length, published, failed };
}

/**
 * Starts the periodic worker. Returns a handle with start()/stop()/tick().
 *
 * @param {object} options - same as pollOutboxOnce, plus intervalMs
 * @param {number} [options.intervalMs]
 */
export function startOutboxWorker({ intervalMs = 5_000, ...pollOptions }) {
  let timer = null;
  let running = false;
  let stopped = false;
  let inFlight = false;
  let currentPromise = null;

  /**
   * Runs one cycle. Resolves with the cycle's `{ claimed, published, failed }`
   * counts so a caller or test can tell an empty cycle from one whose publishes
   * all failed. A poll that throws resolves with an empty cycle (zero counts)
   * and is logged, so the interval loop keeps running.
   *
   * @returns {Promise<{claimed: number, published: number, failed: number}>}
   */
  const tick = async () => {
    if (stopped || inFlight) return { claimed: 0, published: 0, failed: 0 };
    inFlight = true;
    currentPromise = (async () => {
      try {
        return await pollOutboxOnce(pollOptions);
      } catch (err) {
        pollOptions.log?.(`[Outbox] loop error: ${err.message}`);
        return { claimed: 0, published: 0, failed: 0 };
      } finally {
        inFlight = false;
        currentPromise = null;
      }
    })();
    return currentPromise;
  };

  return {
    start() {
      if (running || stopped) return this;
      running = true;
      // unref so the worker never keeps the process alive on its own.
      timer = globalThis.setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      return this;
    },
    async stop() {
      stopped = true;
      running = false;
      if (timer) globalThis.clearInterval(timer);
      timer = null;
      if (currentPromise) {
        await currentPromise;
      }
    },
    /**
     * Runs one cycle immediately — also what tests drive. Resolves with the
     * cycle's counts; see the tick JSDoc above.
     */
    tick,
  };
}
