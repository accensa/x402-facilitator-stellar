/**
 * DLQ worker alert and depth gauge (#559).
 *
 * `startDlqWorker` in src/dlq/worker.js owns two operator-facing behaviours
 * with no other cover: the edge-triggered depth alert (at most one `onAlert`
 * per breach, re-armed when depth drops back to the threshold, comment
 * #DLQ) and the two `x402_dlq_depth` series pushed through `onDepth`.
 *
 * The store is an in-memory stub shaped like
 * `import('./dlq/store.js').DeadLetterStore`; only `claimDue`,
 * `markResolved`, `markRetryFailed` and `countByStatus` are exercised.
 * The interval loop is never started — the tests drive `tick()` directly
 * so the suite stays offline, fast, and deterministic.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptRedelivery,
  startDlqWorker,
  pollDlqOnce,
  DEFAULT_DLQ_BATCH_SIZE,
  DEFAULT_DLQ_LEASE_MS,
} from '../src/dlq/worker.js';

const log = () => {};

/**
 * Builds a store stub. `due` is the queue claimDue returns; the counters are
 * read from `depth`. Each collaborator can be replaced by a function that
 * throws to drive the failure paths.
 */
function makeStore({
  due = [],
  depth = { pending: 0, exhausted: 0, resolved: 0, discarded: 0 },
  claimDue: onClaimDue,
  countByStatus: onCountByStatus,
} = {}) {
  return {
    claimDue: onClaimDue ?? (() => Promise.resolve([...due])),
    countByStatus: onCountByStatus ?? (() => Promise.resolve({ ...depth })),
    markResolved: () => Promise.resolve(),
    markRetryFailed: () => Promise.resolve(),
  };
}

const publish = () => Promise.resolve();

describe('startDlqWorker alert', () => {
  test('alerts exactly once across three consecutive over-threshold ticks', async () => {
    const store = makeStore({ depth: { pending: 5, exhausted: 0 } });
    const alerts = [];
    const worker = startDlqWorker({
      dlq: store,
      publish,
      alertThreshold: 3,
      onAlert: depth => alerts.push({ ...depth }),
      log,
    });

    await worker.tick();
    await worker.tick();
    await worker.tick();

    assert.equal(
      alerts.length,
      1,
      'a queue that stays over the threshold alerts once, not per poll',
    );
    assert.equal(alerts[0].pending, 5);
  });

  test('re-arms after the depth falls back to the threshold and alerts again on the next breach', async () => {
    const current = { pending: 5, exhausted: 1 };
    const store = makeStore({
      depth: current,
      countByStatus: () => Promise.resolve({ ...current }),
    });
    const alerts = [];
    const worker = startDlqWorker({
      dlq: store,
      publish,
      alertThreshold: 5,
      onAlert: depth => alerts.push(depth.pending + depth.exhausted),
      log,
    });

    await worker.tick();
    assert.equal(alerts.length, 1);

    // Back at the threshold: no longer a breach, and the latch resets.
    current.pending = 3;
    current.exhausted = 2;
    await worker.tick();
    assert.equal(alerts.length, 1, 'at-threshold is not a breach');

    // Breach again: the second alert fires because the latch was reset.
    current.pending = 4;
    current.exhausted = 2;
    await worker.tick();
    assert.equal(alerts.length, 2, 'falling back to the threshold re-arms the alert');
  });

  test('alertThreshold = 0 never alerts', async () => {
    const store = makeStore({ depth: { pending: 100, exhausted: 50 } });
    const alerts = [];
    const worker = startDlqWorker({
      dlq: store,
      publish,
      alertThreshold: 0,
      onAlert: depth => alerts.push(depth),
      log,
    });

    await worker.tick();
    await worker.tick();

    assert.equal(alerts.length, 0);
  });
});

describe('startDlqWorker depth gauge', () => {
  test('onDepth receives the pending and exhausted series with the store counts', async () => {
    const store = makeStore({ depth: { pending: 7, exhausted: 3 } });
    const gauges = [];
    const worker = startDlqWorker({
      dlq: store,
      publish,
      alertThreshold: 1000,
      onDepth: gauge => gauges.push(gauge),
      log,
    });

    await worker.tick();

    assert.deepStrictEqual(gauges, [
      { status: 'pending', value: 7 },
      { status: 'exhausted', value: 3 },
    ]);
  });

  test('a rejecting countByStatus marks the gauge stale, logs once, and does not alert without a prior depth (#876)', async () => {
    let countCalls = 0;
    const store = makeStore({
      due: [],
      countByStatus: () => {
        countCalls++;
        return Promise.reject(new Error('count query down'));
      },
    });
    const sinks = [];
    let alerted = false;
    const logs = [];
    const worker = startDlqWorker({
      dlq: store,
      publish,
      alertThreshold: 2,
      onDepth: g => sinks.push(g),
      onAlert: () => {
        alerted = true;
      },
      log: msg => logs.push(msg),
    });

    await worker.tick();
    await worker.tick();

    assert.equal(countCalls, 2);
    assert.equal(
      sinks.length,
      4,
      'each failed-count tick emits stale pending and exhausted gauges',
    );
    assert.equal(sinks[0].status, 'pending');
    assert.equal(sinks[0].stale, true);
    assert.ok(Number.isNaN(sinks[0].value));
    assert.equal(sinks[1].status, 'exhausted');
    assert.equal(sinks[1].stale, true);
    assert.ok(Number.isNaN(sinks[1].value));
    assert.equal(alerted, false, 'no alert without a prior depth reading');
    assert.equal(logs.length, 1, 'one warning per failed count outage, not one per tick');
    assert.match(logs[0], /depth count failed/);

    // Same contract at the pollDlqOnce level.
    const result = await pollDlqOnce({ dlq: store, publish, log });
    assert.equal(result.depth, null);
    assert.equal(result.countError, 'count query down');
  });

  test('two ticks: good count then failing count keeps last-known alert state and marks gauge stale (#876)', async () => {
    let shouldFailCount = false;
    let current = { pending: 5, exhausted: 0, resolved: 0, discarded: 0 };
    const store = makeStore({
      due: [],
      countByStatus: () => {
        if (shouldFailCount) {
          return Promise.reject(new Error('count timeout'));
        }
        return Promise.resolve({ ...current });
      },
    });
    const gauges = [];
    const alerts = [];
    const logs = [];
    const worker = startDlqWorker({
      dlq: store,
      publish,
      alertThreshold: 3,
      onDepth: g => gauges.push(g),
      onAlert: depth => alerts.push({ ...depth }),
      log: msg => logs.push(msg),
    });

    // Tick 1: healthy count over threshold -> fresh gauge and one alert.
    await worker.tick();
    assert.deepStrictEqual(gauges, [
      { status: 'pending', value: 5 },
      { status: 'exhausted', value: 0 },
    ]);
    assert.equal(alerts.length, 1);
    assert.equal(logs.length, 0);

    // Tick 2: countByStatus fails -> stale gauge, one warning, alert does not fire twice.
    shouldFailCount = true;
    await worker.tick();
    assert.equal(gauges.length, 4);
    assert.equal(gauges[2].status, 'pending');
    assert.equal(gauges[2].stale, true);
    assert.ok(Number.isNaN(gauges[2].value));
    assert.equal(gauges[3].status, 'exhausted');
    assert.equal(gauges[3].stale, true);
    assert.ok(Number.isNaN(gauges[3].value));
    assert.equal(alerts.length, 1, 'must not fire the alert twice for one breach');
    assert.equal(logs.length, 1, 'logs one warning for the count failure');

    // Tick 3: still failing -> no second warning, still no duplicate alert.
    await worker.tick();
    assert.equal(alerts.length, 1);
    assert.equal(logs.length, 1, 'does not spam warning on consecutive failed ticks');

    // Tick 4: recovers under threshold -> fresh gauge and resets alert latch.
    shouldFailCount = false;
    current = { pending: 1, exhausted: 0, resolved: 4, discarded: 0 };
    await worker.tick();
    assert.deepStrictEqual(gauges.slice(-2), [
      { status: 'pending', value: 1 },
      { status: 'exhausted', value: 0 },
    ]);

    // Tick 5: breaches again -> re-armed alert fires a second time.
    current = { pending: 4, exhausted: 0, resolved: 4, discarded: 0 };
    await worker.tick();
    assert.equal(alerts.length, 2);
  });

  test('a rejecting claimDue logs and leaves the worker usable on the next tick', async () => {
    let calls = 0;
    const store = makeStore({
      claimDue: () => {
        calls++;
        return Promise.reject(new Error('claim query down'));
      },
      depth: { pending: 1, exhausted: 0 },
    });
    const logs = [];
    const gauges = [];
    const worker = startDlqWorker({
      dlq: store,
      publish,
      alertThreshold: 5,
      onDepth: g => gauges.push(g),
      log: msg => logs.push(msg),
    });

    await worker.tick();
    assert.equal(calls, 1);
    assert.equal(gauges.length, 0, 'no depth is pushed when the poll never completed');
    assert.equal(logs.length, 1, 'the failing poll is reported through log');
    assert.match(logs[0], /poll failed/);

    // Recover: the same worker keeps working after a failed poll.
    store.claimDue = () => Promise.resolve([]);
    await worker.tick();
    assert.deepStrictEqual(gauges, [
      { status: 'pending', value: 1 },
      { status: 'exhausted', value: 0 },
    ]);
  });
});

describe('markResolved failure after publish does not redeliver (#875)', () => {
  test('a failing markResolved does not call markRetryFailed and retries only markResolved on the next tick', async () => {
    const row = {
      id: 42,
      message_id: 'msg-42',
      payload: { event: 'settlement.completed', txHash: 'abc' },
      dlq_attempts: 0,
      status: 'pending',
    };
    let resolved = false;
    let markResolvedCalls = 0;
    let markRetryFailedCalls = 0;
    let publishCalls = 0;
    let failMarkResolved = true;

    const store = {
      claimDue: async () => (resolved ? [] : [{ ...row }]),
      markResolved: async () => {
        markResolvedCalls++;
        if (failMarkResolved) {
          throw new Error('postgres write timeout');
        }
        resolved = true;
      },
      markRetryFailed: async () => {
        markRetryFailedCalls++;
      },
      countByStatus: async () => ({
        pending: resolved ? 0 : 1,
        exhausted: 0,
        resolved: resolved ? 1 : 0,
        discarded: 0,
      }),
    };

    const logs = [];
    const countingPublish = async () => {
      publishCalls++;
    };

    // Tick 1: publish succeeds, markResolved throws.
    const first = await pollDlqOnce({
      dlq: store,
      publish: countingPublish,
      log: msg => logs.push(msg),
    });
    assert.equal(publishCalls, 1, 'event published once');
    assert.equal(markResolvedCalls, 1, 'markResolved attempted once');
    assert.equal(
      markRetryFailedCalls,
      0,
      'markRetryFailed must not be called when publish already succeeded',
    );
    assert.equal(first.failed, 0);
    assert.equal(first.resolved, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /markResolved failed after publish/);

    // Tick 2: markResolved still failing -> must still not republish.
    await pollDlqOnce({
      dlq: store,
      publish: countingPublish,
      log: msg => logs.push(msg),
    });
    assert.equal(publishCalls, 1, 'still only one publish while markResolved is failing');
    assert.equal(markResolvedCalls, 2);
    assert.equal(markRetryFailedCalls, 0);

    // Tick 3: store recovers -> bookkeeping retries markResolved and resolves without republishing.
    failMarkResolved = false;
    const third = await pollDlqOnce({
      dlq: store,
      publish: countingPublish,
      log: msg => logs.push(msg),
    });
    assert.equal(publishCalls, 1, 'publish is never called a second time');
    assert.equal(markResolvedCalls, 3);
    assert.equal(markRetryFailedCalls, 0);
    assert.equal(third.resolved, 1);
    assert.equal(resolved, true);
  });

  test('direct attemptRedelivery separates publish failure from markResolved failure', async () => {
    const row = {
      id: 99,
      message_id: 'msg-99',
      payload: { event: 'settlement.completed' },
      dlq_attempts: 1,
    };
    let publishCalls = 0;
    let markRetryFailedCalls = 0;
    let shouldFailResolve = true;

    const store = {
      markResolved: async () => {
        if (shouldFailResolve) throw new Error('deadlock detected');
      },
      markRetryFailed: async () => {
        markRetryFailedCalls++;
      },
    };

    const res1 = await attemptRedelivery({
      dlq: store,
      row,
      publish: async () => {
        publishCalls++;
      },
    });
    assert.equal(res1.delivered, true);
    assert.equal(res1.resolved, false);
    assert.equal(res1.error, 'deadlock detected');
    assert.equal(publishCalls, 1);
    assert.equal(markRetryFailedCalls, 0);

    shouldFailResolve = false;
    const res2 = await attemptRedelivery({
      dlq: store,
      row,
      publish: async () => {
        publishCalls++;
      },
    });
    assert.equal(res2.delivered, true);
    assert.equal(publishCalls, 1, 'second attempt skips publish and only marks resolved');
    assert.equal(markRetryFailedCalls, 0);
  });
});

describe('pollDlqOnce lease-bounded batch delivery (#868)', () => {
  test('defaults to a bounded batch size smaller than 50 under the 60s lease', async () => {
    assert.equal(DEFAULT_DLQ_BATCH_SIZE, 10);
    assert.equal(DEFAULT_DLQ_LEASE_MS, 60_000);

    let capturedClaim = null;
    const store = makeStore({
      claimDue: async opts => {
        capturedClaim = opts;
        return [];
      },
    });

    await pollDlqOnce({ dlq: store, publish, log });
    assert.deepStrictEqual(capturedClaim, {
      limit: DEFAULT_DLQ_BATCH_SIZE,
      leaseMs: DEFAULT_DLQ_LEASE_MS,
    });
  });

  test('slow receiver stops before lease expiry so a competing replica never double-claims or double-delivers', async () => {
    let clock = 0;
    const now = () => clock;

    // Lease-enforcing in-memory DLQ store mirroring DeadLetterStore.claimDue.
    const rows = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      message_id: `msg-${i + 1}`,
      payload: { id: `msg-${i + 1}` },
      status: 'pending',
      dlq_attempts: 0,
      claimed_at: null,
    }));

    const store = {
      claimDue: async ({ limit, leaseMs }) => {
        const eligible = rows
          .filter(
            r =>
              r.status === 'pending' && (r.claimed_at === null || r.claimed_at < clock - leaseMs),
          )
          .slice(0, limit);
        for (const r of eligible) {
          r.claimed_at = clock;
        }
        return eligible.map(r => ({ ...r }));
      },
      markResolved: async id => {
        const row = rows.find(r => r.id === id);
        if (row) {
          row.status = 'resolved';
          row.claimed_at = null;
        }
      },
      markRetryFailed: async () => {},
      countByStatus: async () => ({
        pending: rows.filter(r => r.status === 'pending').length,
        exhausted: 0,
        resolved: rows.filter(r => r.status === 'resolved').length,
        discarded: 0,
      }),
    };

    const leaseMs = 100;
    const deliveredIds = [];
    const logs = [];
    const slowPublish = async payload => {
      // Simulate a 35ms delivery; 6 rows serially would take 210ms (> 100ms lease).
      clock += 35;
      // Verify no competing replica can claim rows mid-delivery while the lease holds.
      const stolen = await store.claimDue({ limit: 10, leaseMs });
      assert.equal(stolen.length, 0, 'no in-flight row may be re-claimed before lease expiry');
      deliveredIds.push(payload.id);
    };

    // Cycle 1 (worker A): claims 6 rows at t=0, delivers 2 (t=70ms >= 50ms budget), defers 4.
    const cycle1 = await pollDlqOnce({
      dlq: store,
      publish: slowPublish,
      batchSize: 10,
      leaseMs,
      now,
      log: msg => logs.push(msg),
    });
    assert.equal(cycle1.claimed, 6);
    assert.equal(cycle1.resolved, 2);
    assert.equal(cycle1.deferred, 4);
    assert.ok(clock < leaseMs, 'worker stopped before the lease expired');
    assert.ok(logs.some(m => m.includes('lease budget reached')));

    // Advance past the first lease so worker B can cleanly claim the untouched 4 rows.
    clock = 105;
    const cycle2 = await pollDlqOnce({
      dlq: store,
      publish: slowPublish,
      batchSize: 10,
      leaseMs,
      now,
      log: msg => logs.push(msg),
    });
    assert.equal(cycle2.claimed, 4);
    assert.equal(cycle2.resolved, 2);
    assert.equal(cycle2.deferred, 2);

    // Advance past the second lease so the remaining 2 rows complete.
    clock = 210;
    const cycle3 = await pollDlqOnce({
      dlq: store,
      publish: slowPublish,
      batchSize: 10,
      leaseMs,
      now,
      log: msg => logs.push(msg),
    });
    assert.equal(cycle3.claimed, 2);
    assert.equal(cycle3.resolved, 2);
    assert.equal(cycle3.deferred, 0);

    // Every message was delivered exactly once across all replicas and cycles.
    assert.deepStrictEqual(deliveredIds.sort(), [
      'msg-1',
      'msg-2',
      'msg-3',
      'msg-4',
      'msg-5',
      'msg-6',
    ]);
  });
});
