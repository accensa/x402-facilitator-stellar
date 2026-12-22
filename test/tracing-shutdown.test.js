/**
 * Tracing shutdown (#909).
 *
 * Covers the shutdown export: disabled tracing resolves immediately, and an
 * enabled SDK awaits the OTLP exporter flush while concurrent/repeated calls
 * share one shutdown attempt.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { initTracing, shutdownTracing, tracer } from '../src/tracing.js';

function startCollector({ delayMs = 0 } = {}) {
  let received = 0;
  let responded = false;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/traces') {
      received += 1;
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        const finish = () => {
          responded = true;
          res.statusCode = 200;
          res.end();
        };
        if (delayMs > 0) setTimeout(finish, delayMs).unref();
        else finish();
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  return new Promise(resolve =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        get received() {
          return received;
        },
        get responded() {
          return responded;
        },
      }),
    ),
  );
}

describe('tracing shutdown', () => {
  test('resolves immediately when tracing is disabled', async () => {
    const sdk = initTracing({ TRACING_ENABLED: 'false' });
    assert.equal(sdk, null);
    await shutdownTracing();
    await shutdownTracing();
  });

  test('awaits the exporter flush and is idempotent', async () => {
    const collector = await startCollector({ delayMs: 150 });
    try {
      initTracing({
        TRACING_ENABLED: 'true',
        OTEL_SERVICE_NAME: 'shutdown-test',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.server.address().port}`,
        OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '2000',
      });

      const span = tracer.startSpan('shutdown.span');
      span.end();

      const started = Date.now();
      const first = shutdownTracing();
      const second = shutdownTracing();
      assert.equal(first, second, 'concurrent calls share one shutdown attempt');

      await first;

      assert.equal(collector.received, 1, 'span should be exported');
      assert.equal(collector.responded, true, 'shutdown should wait for the collector response');
      assert.ok(
        Date.now() - started < 1500,
        'shutdown should finish once the exporter response arrives, not at its timeout',
      );

      await shutdownTracing();
    } finally {
      collector.server.closeAllConnections?.();
      await new Promise(resolve => collector.server.close(resolve));
    }
  });
});
