/**
 * Tracing shutdown timeout (#909).
 *
 * Kept in its own test file because OpenTelemetry's global tracer provider is
 * process-wide: a second SDK init after a shutdown in the same process would
 * see a stale tracer, which this test does not need.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { initTracing, shutdownTracing, tracer } from '../src/tracing.js';

test('tracing shutdown bounds the wait by the exporter timeout', async () => {
  let responded = false;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/traces') {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        setTimeout(() => {
          responded = true;
          res.statusCode = 200;
          res.end();
        }, 2000).unref();
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    initTracing({
      TRACING_ENABLED: 'true',
      OTEL_SERVICE_NAME: 'shutdown-bound-test',
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
      OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '100',
    });

    const span = tracer.startSpan('shutdown.bound');
    span.end();

    const started = Date.now();
    await shutdownTracing();
    const elapsed = Date.now() - started;

    assert.ok(elapsed >= 50, `expected to wait for the exporter timeout, took ${elapsed}ms`);
    assert.ok(elapsed < 1000, `expected the wait to be bounded, took ${elapsed}ms`);
    assert.equal(responded, false, 'the slow collector should not have answered yet');
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
