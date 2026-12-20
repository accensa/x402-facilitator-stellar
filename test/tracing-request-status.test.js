/**
 * Request span `http.status_code` and 4xx vs 5xx status mapping (#917).
 *
 * Verifies that `withRequestSpan` reads the HTTP status from `reply.statusCode`,
 * attaches `http.status_code` alongside the existing `http.method`, `http.route`,
 * and `tenant.id` attributes, marks `>= 500` responses as `SpanStatusCode.ERROR`,
 * and leaves `2xx`/`4xx` responses non-error.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { withRequestSpan } from '../src/tracing.js';
import { resolveConfig } from '../src/config.js';
import { createApp } from '../src/app.js';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
trace.setGlobalTracerProvider(provider);

after(async () => {
  await provider.shutdown();
});

function makeReply(initialCode = 200) {
  return {
    statusCode: initialCode,
    code(code) {
      this.statusCode = code;
      return this;
    },
  };
}

describe('withRequestSpan HTTP status recording (#917)', () => {
  test('records 200 http.status_code and leaves span status non-error', async () => {
    exporter.reset();
    const req = { method: 'POST', headers: {}, routeOptions: { url: '/verify' }, keyId: 'k1' };
    const reply = makeReply(200);

    await withRequestSpan('HTTP POST /verify', req, reply, async () => reply);

    const [span] = exporter.getFinishedSpans();
    assert.ok(span);
    assert.equal(span.attributes['http.status_code'], 200);
    assert.equal(span.attributes['http.method'], 'POST');
    assert.equal(span.attributes['http.route'], '/verify');
    assert.equal(span.attributes['tenant.id'], 'k1');
    assert.notEqual(span.status.code, SpanStatusCode.ERROR);
  });

  test('records 4xx http.status_code from reply without setting ERROR status', async () => {
    exporter.reset();
    const req = { method: 'POST', headers: {}, routeOptions: { url: '/verify' } };
    const reply = makeReply(200);

    await withRequestSpan('HTTP POST /verify', req, reply, async () => {
      reply.code(400);
      return reply;
    });

    const [span] = exporter.getFinishedSpans();
    assert.ok(span);
    assert.equal(span.attributes['http.status_code'], 400);
    assert.notEqual(span.status.code, SpanStatusCode.ERROR);
  });

  test('records 5xx http.status_code from reply and sets ERROR status', async () => {
    exporter.reset();
    const req = { method: 'POST', headers: {}, routeOptions: { url: '/settle' } };
    const reply = makeReply(200);

    await withRequestSpan('HTTP POST /settle', req, reply, async () => {
      reply.code(503);
      return reply;
    });

    const [span] = exporter.getFinishedSpans();
    assert.ok(span);
    assert.equal(span.attributes['http.status_code'], 503);
    assert.equal(span.status.code, SpanStatusCode.ERROR);
  });

  test('records 500 http.status_code and ERROR status on unhandled exception', async () => {
    exporter.reset();
    const req = { method: 'POST', headers: {}, routeOptions: { url: '/settle' } };
    const reply = makeReply(200);

    await assert.rejects(
      () =>
        withRequestSpan('HTTP POST /settle', req, reply, async () => {
          throw new Error('database offline');
        }),
      /database offline/,
    );

    const [span] = exporter.getFinishedSpans();
    assert.ok(span);
    assert.equal(span.attributes['http.status_code'], 500);
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.status.message, 'database offline');
  });

  test('integration: Fastify /verify and /settle spans distinguish 200, 400, and 500', async () => {
    process.env.FACILITATOR_SECRET = StrKey.encodeEd25519SecretSeed(crypto.randomBytes(32));
    const config = resolveConfig(process.env);
    let failRateLimit = false;

    const facilitator = {
      async verify() {
        return { isValid: true };
      },
      async settle() {
        return { success: true, transaction: 'tx_ok', network: 'stellar:testnet' };
      },
      getSupported() {
        return { schemes: {} };
      },
    };
    const rateLimiter = {
      async checkVerify() {
        if (failRateLimit) throw new Error('rate limiter crashed');
        return { allowed: true };
      },
      async recordVerify() {},
      async checkSettle() {
        return { allowed: true };
      },
      async recordSettle() {},
      async checkCatalog() {
        return { allowed: true };
      },
      async recordCatalog() {},
      async getUsage() {
        return {};
      },
    };
    const catalog = {
      async getResource() {
        return undefined;
      },
      async upsertResource() {},
      async listResources() {
        return { items: [], total: 0 };
      },
      async search() {
        return { resources: [], pagination: {} };
      },
    };

    const app = await createApp(config, facilitator, rateLimiter, catalog, null, {});
    const validPayload = {
      paymentPayload: { transaction: 'xdr', signature: 'sig' },
      paymentRequirements: {
        scheme: 'exact',
        network: 'stellar:testnet',
        payTo: 'GABC',
        maxAmountRequired: '1',
        asset: 'USDC',
      },
    };

    try {
      // 200 OK
      exporter.reset();
      const okRes = await app.inject({ method: 'POST', url: '/verify', payload: validPayload });
      assert.equal(okRes.statusCode, 200);
      const okSpan = exporter.getFinishedSpans().find(s => s.name === 'HTTP POST /verify');
      assert.ok(okSpan);
      assert.equal(okSpan.attributes['http.status_code'], 200);
      assert.notEqual(okSpan.status.code, SpanStatusCode.ERROR);

      // 400 Bad Request (malformed body) -> http.status_code=400, NOT ERROR
      exporter.reset();
      const badRes = await app.inject({ method: 'POST', url: '/verify', payload: {} });
      assert.equal(badRes.statusCode, 400);
      const badSpan = exporter.getFinishedSpans().find(s => s.name === 'HTTP POST /verify');
      assert.ok(badSpan);
      assert.equal(badSpan.attributes['http.status_code'], 400);
      assert.notEqual(badSpan.status.code, SpanStatusCode.ERROR);

      // 500 Internal Server Error -> http.status_code=500, ERROR
      failRateLimit = true;
      exporter.reset();
      const errRes = await app.inject({ method: 'POST', url: '/verify', payload: validPayload });
      assert.equal(errRes.statusCode, 500);
      const errSpan = exporter.getFinishedSpans().find(s => s.name === 'HTTP POST /verify');
      assert.ok(errSpan);
      assert.equal(errSpan.attributes['http.status_code'], 500);
      assert.equal(errSpan.status.code, SpanStatusCode.ERROR);
    } finally {
      await app.close();
    }
  });
});
