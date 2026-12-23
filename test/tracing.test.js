/**
 * Tracing bootstrap (#tracing).
 *
 * Covers the two properties the rest of the code relies on: tracing can be
 * disabled wholesale, and when enabled it starts exactly one SDK (idempotent)
 * that actually produces spans via the shared @opentelemetry/api tracer and
 * exports them over OTLP. A local mock OTLP/HTTP receiver stands in for Jaeger
 * or Honeycomb so the export path is exercised without a real backend.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { trace } from '@opentelemetry/api';
import { initTracing, tracer, withRequestSpan } from '../src/tracing.js';
import { createAuthMiddlewareWithJwt } from '../src/auth-http.js';

test('disabled when TRACING_ENABLED=false', () => {
  const sdk = initTracing({ TRACING_ENABLED: 'false' });
  assert.equal(sdk, null);
  // No SDK running means there is no active span to annotate.
  assert.equal(trace.getActiveSpan(), undefined);
});

test('starts a single idempotent SDK, emits and exports spans', async () => {
  // Mock OTLP/HTTP receiver: records that a trace was POSTed to it.
  let received = 0;
  let headers;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/traces') {
      received += 1;
      headers = req.headers;
      res.statusCode = 200;
    } else {
      res.statusCode = 404;
    }
    res.end();
  });
  await new Promise(resolve => server.listen(0, resolve));
  const { port } = server.address();

  const first = initTracing({
    TRACING_ENABLED: 'true',
    OTEL_SERVICE_NAME: 'test-facilitator',
    OTEL_EXPORTER_OTLP_HEADERS: 'x-tags=first,second, x-tenant-id = team=blue==',
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
  });
  assert.ok(first, 'expected an initialized SDK');
  assert.equal(initTracing({ TRACING_ENABLED: 'true' }), first, 'must be idempotent');

  // The tracer the transport uses must yield usable spans carrying attributes.
  const attrs = await tracer.startActiveSpan('test.span', async span => {
    span.setAttribute('tenant.id', 'key_0');
    span.setAttribute('x402.transaction.id', 'tx-hash');
    const active = trace.getActiveSpan();
    assert.ok(active, 'span should be active within startActiveSpan');
    span.end();
    return {
      tenant: active?.attributes?.['tenant.id'],
      tx: active?.attributes?.['x402.transaction.id'],
    };
  });
  assert.equal(attrs.tenant, 'key_0');
  assert.equal(attrs.tx, 'tx-hash');

  // #904: the span starts as 'open'; once auth sets the key id, the active
  // span's tenant.id is updated. Open mode stays 'open'.
  const secret = 's3cret-0123456789abcdefghijklmnopqrstuvwxyz';
  const keys = [
    {
      id: 'ADMIN',
      hash: crypto.createHash('sha256').update(secret).digest(),
      expiresAt: null,
      revoked: false,
    },
  ];
  const authed = createAuthMiddlewareWithJwt({
    config: { apiKeys: keys },
    audit: () => {},
  });
  const reply = {
    header() {
      return reply;
    },
    code() {
      return reply;
    },
    send() {
      return reply;
    },
  };

  const authedReq = {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}` },
    url: '/verify',
  };
  await withRequestSpan('HTTP POST /verify', authedReq, { statusCode: 200 }, async span => {
    assert.equal(span.attributes['tenant.id'], 'open', 'span starts before auth');
    await authed.requireApiKey(authedReq, reply);
    assert.equal(span.attributes['tenant.id'], 'ADMIN', 'span carries the authenticated key id');
  });

  const openReq = { method: 'POST', headers: {}, url: '/verify' };
  const open = createAuthMiddlewareWithJwt({ config: { apiKeys: [] }, audit: () => {} });
  await withRequestSpan('HTTP POST /verify', openReq, { statusCode: 200 }, async span => {
    await open.requireApiKey(openReq, reply);
    assert.equal(span.attributes['tenant.id'], 'open', 'open mode stays open');
  });

  await withRequestSpan(
    'HTTP GET /missing',
    { method: 'GET', headers: {}, url: '/missing/unique-path?query=value' },
    { statusCode: 404 },
    async span => {
      assert.equal(span.attributes['http.route'], '<unmatched>');
    },
  );
  await withRequestSpan(
    'HTTP GET /users/:id',
    {
      method: 'GET',
      headers: {},
      url: '/users/42',
      routeOptions: { url: '/users/:id' },
    },
    { statusCode: 200 },
    async span => {
      assert.equal(span.attributes['http.route'], '/users/:id');
    },
  );

  await first.shutdown();
  assert.equal(received, 1, 'shutdown should have flushed the span to OTLP');

  await new Promise(resolve => server.close(resolve));
  assert.equal(headers['x-tags'], 'first,second');
  assert.equal(headers['x-tenant-id'], 'team=blue==');
});
