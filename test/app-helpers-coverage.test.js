import test from 'node:test';
import assert from 'node:assert/strict';
import { renderFullMetrics, createDbHealthCheck, createRedisHealthCheck } from '../src/app.js';

test('renderFullMetrics prepends registry output and appends signer metrics (#959)', () => {
  const result = renderFullMetrics({ render: () => 'base\n' });
  assert.equal(typeof result, 'string');
  assert.equal(result.startsWith('base\n'), true);
  assert.ok(result.length > 'base\n'.length);
});

test('createDbHealthCheck returns { ok: false, error } for an unreachable postgres URL (#960)', async () => {
  const result = await createDbHealthCheck('postgres://127.0.0.1:1/none')();
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
});

test('createRedisHealthCheck returns { ok: false, error } for an unreachable redis URL (#961)', async () => {
  const result = await createRedisHealthCheck('redis://127.0.0.1:1')();
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
});
