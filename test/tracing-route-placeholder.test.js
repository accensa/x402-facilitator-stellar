/**
 * Unmatched request spans use a fixed `http.route` placeholder (#918).
 *
 * Prevents high-cardinality trace dimensions from arbitrary 404/scanner URLs
 * while keeping the matched route template and `http.method` intact.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { UNMATCHED_ROUTE, withRequestSpan } from '../src/tracing.js';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
trace.setGlobalTracerProvider(provider);

after(async () => {
  await provider.shutdown();
});

describe('withRequestSpan http.route cardinality bound (#918)', () => {
  test('unmatched requests report the constant placeholder instead of the raw URL', async () => {
    exporter.reset();

    await withRequestSpan(
      'HTTP GET',
      { method: 'GET', headers: {}, url: '/wp-admin/setup.php?probe=1' },
      async () => {},
    );
    await withRequestSpan(
      'HTTP POST',
      { method: 'POST', headers: {}, routeOptions: {}, url: '/arbitrary/random/404-path' },
      async () => {},
    );

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 2);
    assert.equal(spans[0].attributes['http.route'], UNMATCHED_ROUTE);
    assert.equal(spans[0].attributes['http.method'], 'GET');
    assert.equal(spans[1].attributes['http.route'], UNMATCHED_ROUTE);
    assert.equal(spans[1].attributes['http.method'], 'POST');
  });

  test('matched requests still report their route template', async () => {
    exporter.reset();

    await withRequestSpan(
      'HTTP GET /settlements/:id',
      {
        method: 'GET',
        headers: {},
        url: '/settlements/tx_123?raw=1',
        routeOptions: { url: '/settlements/:id' },
      },
      async () => {},
    );

    const [span] = exporter.getFinishedSpans();
    assert.ok(span);
    assert.equal(span.attributes['http.route'], '/settlements/:id');
    assert.equal(span.attributes['http.method'], 'GET');
  });
});
