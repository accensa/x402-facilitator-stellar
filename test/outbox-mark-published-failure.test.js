/**
 * A failed markPublished never causes a second publish (#893).
 *
 * `publish` and `markPublished` used to share one try, so a database error on
 * the mark sent an already-delivered event down the failure path: markFailed
 * put the row back to pending and the next cycle published it again. A
 * receiver crediting a balance on `settlement.completed` credited twice.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pollOutboxOnce } from '../src/outbox/worker.js';

/**
 * An outbox whose claimBatch hands back the same row every cycle, as the real
 * store does once a claimed row's lease expires, with a scripted mark.
 */
function flakyMarkOutbox({ markFailures }) {
  const calls = { markPublished: 0, markFailed: 0 };
  let failuresLeft = markFailures;
  const row = {
    id: 7,
    event_id: 'evt-7',
    type: 'settlement.completed',
    attempts: 0,
    payload: { type: 'settlement.completed', amount: '1000', url: 'https://hook.example/x' },
  };
  return {
    calls,
    outbox: {
      claimBatch: async () => [row],
      markPublished: async () => {
        calls.markPublished++;
        if (failuresLeft > 0) {
          failuresLeft--;
          throw new Error('connection terminated unexpectedly');
        }
      },
      markFailed: async () => {
        calls.markFailed++;
      },
    },
  };
}

describe('outbox worker: publish result is kept apart from bookkeeping (#893)', () => {
  test('a failing mark yields one publish, never markFailed', async () => {
    const { outbox, calls } = flakyMarkOutbox({ markFailures: 1 });
    const published = [];
    const logs = [];
    const publish = async record => {
      published.push(record);
    };

    const first = await pollOutboxOnce({ outbox, publish, log: m => logs.push(m) });
    assert.deepEqual(first, { claimed: 1, published: 1, failed: 0 });
    assert.equal(calls.markFailed, 0, 'a delivered event is not a failed one');
    assert.ok(logs.some(m => /WARNING event evt-7 was published but markPublished failed/.test(m)));

    // The row is claimed again (lease expired): only the mark is retried.
    const second = await pollOutboxOnce({ outbox, publish, log: m => logs.push(m) });
    assert.deepEqual(second, { claimed: 1, published: 0, failed: 0 });

    assert.equal(published.length, 1, 'exactly one publish');
    assert.equal(calls.markPublished, 2, 'the mark was retried as bookkeeping');
    assert.equal(calls.markFailed, 0);
  });

  test('a mark that keeps failing is retried, still without a republish', async () => {
    const { outbox, calls } = flakyMarkOutbox({ markFailures: 3 });
    let publishes = 0;
    const logs = [];
    const options = {
      outbox,
      publish: async () => {
        publishes++;
      },
      log: m => logs.push(m),
    };
    for (let i = 0; i < 4; i++) await pollOutboxOnce(options);
    assert.equal(publishes, 1);
    assert.equal(calls.markPublished, 4);
    assert.equal(calls.markFailed, 0);
    assert.ok(logs.some(m => /already published; markPublished failed again/.test(m)));
  });

  test('once the mark lands the row is forgotten, so a re-enqueued row publishes again', async () => {
    const { outbox } = flakyMarkOutbox({ markFailures: 1 });
    let publishes = 0;
    const options = { outbox, publish: async () => void publishes++ };
    await pollOutboxOnce(options); // publish, mark fails
    await pollOutboxOnce(options); // mark retried and lands
    await pollOutboxOnce(options); // the store handing the row back now means a new delivery
    assert.equal(publishes, 2);
  });

  test('a failing publish still goes down the failure path', async () => {
    const { outbox, calls } = flakyMarkOutbox({ markFailures: 0 });
    const result = await pollOutboxOnce({
      outbox,
      publish: async () => {
        throw new Error('broker down');
      },
    });
    assert.deepEqual(result, { claimed: 1, published: 0, failed: 1 });
    assert.equal(calls.markFailed, 1);
    assert.equal(calls.markPublished, 0);
  });

  test('the envelope keeps its field order: payload first, then id and publishedAt', async () => {
    const { outbox } = flakyMarkOutbox({ markFailures: 1 });
    let record;
    await pollOutboxOnce({
      outbox,
      publish: async r => {
        record = r;
      },
      now: () => new Date('2026-01-02T03:04:05.000Z'),
    });
    assert.deepEqual(Object.keys(record), ['type', 'amount', 'url', 'id', 'publishedAt']);
    assert.equal(record.id, 'evt-7');
    assert.equal(record.publishedAt, '2026-01-02T03:04:05.000Z');
  });

  test('state is per store: another outbox with the same row id still publishes', async () => {
    const a = flakyMarkOutbox({ markFailures: 1 });
    const b = flakyMarkOutbox({ markFailures: 0 });
    let publishes = 0;
    const publish = async () => void publishes++;
    await pollOutboxOnce({ outbox: a.outbox, publish });
    await pollOutboxOnce({ outbox: b.outbox, publish });
    assert.equal(publishes, 2);
  });
});
