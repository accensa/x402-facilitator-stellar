/**
 * GET /admin/dlq repeated status query parameter handling (#778).
 *
 * When a caller sends repeated status query parameters (e.g.
 * `?status=pending&status=exhausted`), Fastify parses `req.query.status` as an
 * array. The route validates every element against the allowed set and returns
 * merged results across the requested statuses rather than rejecting with 400.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { serve, testConfig, TEST_SECRET } from './helpers/app.js';

const AUTH = { authorization: `Bearer ${TEST_SECRET}` };

const ROWS = [
  { id: 1, message_id: 'm-1', status: 'pending', created_at: '2026-10-01T10:00:00.000Z' },
  { id: 2, message_id: 'm-2', status: 'exhausted', created_at: '2026-10-02T10:00:00.000Z' },
  { id: 3, message_id: 'm-3', status: 'resolved', created_at: '2026-10-03T10:00:00.000Z' },
  { id: 4, message_id: 'm-4', status: 'pending', created_at: '2026-10-04T10:00:00.000Z' },
  { id: 5, message_id: 'm-5', status: 'discarded', created_at: '2026-10-05T10:00:00.000Z' },
];

function dlqStub() {
  const calls = [];
  return {
    calls,
    list: async ({ status, limit, offset }) => {
      calls.push({ status, limit, offset });
      const filtered = status ? ROWS.filter(r => r.status === status) : [...ROWS];
      filtered.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      return { items: filtered.slice(offset, offset + limit), total: filtered.length };
    },
  };
}

async function withDlq(fn) {
  const dlq = dlqStub();
  const app = await serve({
    config: testConfig({ apiKeys: [`admin:${TEST_SECRET}`] }),
    extras: { dlq: { store: dlq, publish: async () => {} } },
  });
  try {
    await fn(app, dlq);
  } finally {
    await app.close();
  }
}

describe('GET /admin/dlq repeated status query parameters (#778)', () => {
  test('repeated valid status parameters return merged newest-first items with 200', async () => {
    await withDlq(async (app, dlq) => {
      const res = await app.get('/admin/dlq?status=pending&status=exhausted', AUTH);
      assert.equal(res.status, 200);

      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.pagination.total, 3);
      assert.deepEqual(
        body.items.map(item => item.id),
        [4, 2, 1],
      );
      assert.equal(dlq.calls.length, 2);
      assert.deepEqual(
        dlq.calls.map(c => c.status),
        ['pending', 'exhausted'],
      );
    });
  });

  test('duplicate identical status values deduplicate to a single store query', async () => {
    await withDlq(async (app, dlq) => {
      const res = await app.get('/admin/dlq?status=pending&status=pending', AUTH);
      assert.equal(res.status, 200);

      const body = await res.json();
      assert.equal(body.pagination.total, 2);
      assert.deepEqual(
        body.items.map(item => item.id),
        [4, 1],
      );
      assert.equal(dlq.calls.length, 1);
      assert.deepEqual(dlq.calls[0], { status: 'pending', limit: 50, offset: 0 });
    });
  });

  test('repeated status parameters respect limit and offset pagination', async () => {
    await withDlq(async app => {
      const res = await app.get(
        '/admin/dlq?status=pending&status=exhausted&limit=1&offset=1',
        AUTH,
      );
      assert.equal(res.status, 200);

      const body = await res.json();
      assert.equal(body.pagination.limit, 1);
      assert.equal(body.pagination.offset, 1);
      assert.equal(body.pagination.total, 3);
      assert.deepEqual(
        body.items.map(item => item.id),
        [2],
      );
    });
  });

  test('invalid status inside a repeated status array returns 400 invalid_status', async () => {
    await withDlq(async (app, dlq) => {
      const res = await app.get('/admin/dlq?status=pending&status=bogus', AUTH);
      assert.equal(res.status, 400);

      const body = await res.json();
      assert.deepEqual(body, { error: 'invalid_request', reason: 'invalid_status' });
      assert.equal(dlq.calls.length, 0);
    });
  });

  test('single valid status string continues to filter as before', async () => {
    await withDlq(async (app, dlq) => {
      const res = await app.get('/admin/dlq?status=resolved', AUTH);
      assert.equal(res.status, 200);

      const body = await res.json();
      assert.equal(body.pagination.total, 1);
      assert.deepEqual(
        body.items.map(item => item.id),
        [3],
      );
      assert.equal(dlq.calls.length, 1);
      assert.deepEqual(dlq.calls[0], { status: 'resolved', limit: 50, offset: 0 });
    });
  });

  test('single invalid status string continues to return 400', async () => {
    await withDlq(async (app, dlq) => {
      const res = await app.get('/admin/dlq?status=unknown', AUTH);
      assert.equal(res.status, 400);

      const body = await res.json();
      assert.deepEqual(body, { error: 'invalid_request', reason: 'invalid_status' });
      assert.equal(dlq.calls.length, 0);
    });
  });
});
