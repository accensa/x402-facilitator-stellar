/**
 * `x402_rpc_retries_total` label set matches the documented `{code}` contract (#910).
 *
 * Dropping the unbounded `host` label prevents rotating/failover RPC endpoints
 * from growing Prometheus series cardinality without bound.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMetrics } from '../src/metrics.js';

describe('x402_rpc_retries_total label set (#910)', () => {
  test('two retries on the same code across different hosts render as one series', () => {
    const metrics = createMetrics();

    metrics.incRpcRetry({ code: 'ETIMEDOUT', host: 'https://rpc-primary.stellar.org:443' });
    metrics.incRpcRetry({ code: 'ETIMEDOUT', host: 'https://rpc-failover.stellar.org:8443/v1' });

    const rendered = metrics.render();
    const retryLines = rendered
      .split('\n')
      .filter(line => line.startsWith('x402_rpc_retries_total{'));

    assert.deepEqual(retryLines, ['x402_rpc_retries_total{code="ETIMEDOUT"} 2']);
    assert.doesNotMatch(rendered, /x402_rpc_retries_total\{[^}]*host=/);
  });

  test('distinct error codes emit distinct series and missing code defaults to unknown', () => {
    const metrics = createMetrics();

    metrics.incRpcRetry({ code: 'ECONNRESET', host: 'https://rpc-a.example' });
    metrics.incRpcRetry({ host: 'https://rpc-b.example' });

    const rendered = metrics.render();
    const retryLines = rendered
      .split('\n')
      .filter(line => line.startsWith('x402_rpc_retries_total{'));

    assert.deepEqual(retryLines, [
      'x402_rpc_retries_total{code="ECONNRESET"} 1',
      'x402_rpc_retries_total{code="unknown"} 1',
    ]);
  });
});
