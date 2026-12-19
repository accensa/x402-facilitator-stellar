/**
 * Outbox exhaustion comes from the store's markFailed result (#956).
 *
 * `row.attempts` is a snapshot taken at claim time. `markFailed` is the source
 * of truth for the attempt counter, so the worker must wait for its returned
 * attempt count before deciding whether the row is exhausted and before
 * inserting a dead letter. A stale snapshot can be one cycle behind the store.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pollOutboxOnce } from '../src/outbox/worker.js';

function makeRow(attempts) {
  return {
    id: 11,
    event_id: 'evt-11',
    type: 'settlement.completed',
    payload: { transaction: 'tx-11' },
    attempts,
  };
}

function makeOutbox({ attempts, result }) {
  const calls = { markFailed: 0 };
  return {
    calls,
    outbox: {
      claimBatch: async () => [makeRow(attempts)],
      markPublished: async () => {},
      markFailed: async (...args) => {
        calls.markFailed++;
        if (typeof result === 'function') return result(...args);
        return result;
      },
    },
  };
}

function makeDlq() {
  const inserts = [];
  return {
    inserts,
    dlq: {
      insert: async event => {
        inserts.push(event);
        return 1;
      },
    },
  };
}

const failingPublish = async () => {
  throw new Error('broker unreachable');
};

describe('outbox worker exhaustion uses markFailed result (#956)', () => {
  test('does not dead-letter when the store reports the row is not exhausted', async () => {
    const { outbox, calls } = makeOutbox({ attempts: 9, result: 1 });
    const { dlq, inserts } = makeDlq();

    const result = await pollOutboxOnce({
      outbox,
      publish: failingPublish,
      maxAttempts: 10,
      dlq,
      log: () => {},
    });

    assert.equal(result.failed, 1);
    assert.equal(calls.markFailed, 1);
    assert.equal(inserts.length, 0, 'stale row.attempts must not trigger a DLQ insert');
  });

  test('dead-letters when the store reports the attempt count reached the cap', async () => {
    const { outbox } = makeOutbox({ attempts: 8, result: 10 });
    const { dlq, inserts } = makeDlq();

    await pollOutboxOnce({
      outbox,
      publish: failingPublish,
      maxAttempts: 10,
      dlq,
      log: () => {},
    });

    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].messageId, 'evt-11');
    assert.equal(inserts[0].source, 'outbox');
    assert.equal(inserts[0].type, 'settlement.completed');
    assert.equal(inserts[0].error, 'broker unreachable');
    assert.equal(inserts[0].deliveryAttempts, 10, 'DLQ records the store attempt count');
    assert.deepEqual(inserts[0].payload, {
      transaction: 'tx-11',
      id: 'evt-11',
      publishedAt: inserts[0].payload.publishedAt,
    });
  });

  test('accepts an object result that carries attempts', async () => {
    const { outbox } = makeOutbox({ attempts: 9, result: { attempts: 10, status: 'failed' } });
    const { dlq, inserts } = makeDlq();

    await pollOutboxOnce({
      outbox,
      publish: failingPublish,
      maxAttempts: 10,
      dlq,
      log: () => {},
    });

    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].deliveryAttempts, 10);
  });

  test('does not dead-letter when markFailed throws before confirming exhaustion', async () => {
    const { outbox } = makeOutbox({
      attempts: 9,
      result: () => {
        throw new Error('write failed');
      },
    });
    const { dlq, inserts } = makeDlq();
    const logs = [];

    const result = await pollOutboxOnce({
      outbox,
      publish: failingPublish,
      maxAttempts: 10,
      dlq,
      log: msg => logs.push(msg),
    });

    assert.equal(result.failed, 1);
    assert.equal(inserts.length, 0);
    assert.ok(logs.some(msg => /markFailed for event evt-11 failed/.test(msg)));
  });
});
