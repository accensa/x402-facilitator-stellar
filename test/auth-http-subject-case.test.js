/**
 * Issue #912: a JWT subject is an opaque, case-sensitive identifier.
 *
 * The middleware used to uppercase `sub`/`azp` before assigning `req.keyId`,
 * which collapsed two tenants whose subjects differed only in case into one
 * rate-limit bucket, usage report and audit trail. This suite pins the
 * normalisation rule: JWT subjects are kept exactly as the issuer sent them,
 * while API-key ids keep their historical uppercase form.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createAuthMiddlewareWithJwt } from '../src/auth-http.js';
import { RateLimiter } from '../src/rate-limit.js';
import { captureAudit, serve, testConfig, TEST_SECRET, VALID_BODY } from './helpers/app.js';

const ISSUER = 'https://auth.example.com';
const AUDIENCE = 'x402-facilitator';

const LIMITS = {
  verifyRpm: 10,
  settleRpm: 10,
  settleRph: 10,
  settleRpd: 10,
  feeSpd: 1000,
  catalogRpm: 10,
  catalogReadRpm: 10,
};

function reply() {
  return {
    statusCode: 200,
    header() {
      return this;
    },
    code(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
}

async function startJwks() {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'k912';
  jwk.alg = 'EdDSA';
  jwk.use = 'sig';

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const jwksUri = `http://127.0.0.1:${server.address().port}/jwks.json`;

  async function signToken(subject) {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k912' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  }

  return { server, jwksUri, signToken, close: () => new Promise(resolve => server.close(resolve)) };
}

function jwtConfig(jwksUri, apiKeys = []) {
  return {
    ...testConfig({ apiKeys }),
    jwt: { jwksUri, issuer: ISSUER, audience: AUDIENCE },
  };
}

describe('JWT subject case is preserved (#912)', () => {
  test('req.keyId keeps each subject spelling; API-key ids stay uppercase', async () => {
    const { jwksUri, signToken, close } = await startJwks();
    try {
      const mw = createAuthMiddlewareWithJwt({
        config: jwtConfig(jwksUri, [`admin:${TEST_SECRET}`]),
        audit: () => {},
      });

      for (const subject of ['Acme', 'acme']) {
        const req = {
          headers: { authorization: `Bearer ${await signToken(subject)}` },
          ip: '127.0.0.1',
          span: {},
        };
        await mw.requireApiKey(req, reply());
        assert.equal(req.keyId, subject);
        assert.equal(req.span.keyId, subject);
      }

      const apiKeyReq = {
        headers: { authorization: `Bearer ${TEST_SECRET}` },
        ip: '127.0.0.1',
      };
      await mw.requireApiKey(apiKeyReq, reply());
      assert.equal(apiKeyReq.keyId, 'ADMIN');
    } finally {
      await close();
    }
  });

  test('usage buckets, per-key limits and audit actors keep the subject case', async t => {
    const { jwksUri, signToken, close } = await startJwks();
    const audit = captureAudit();
    const rateLimiter = new RateLimiter({
      global: { ...LIMITS },
      // _getKeyConfig looks this up uppercase, so a mixed-case JWT subject
      // must still receive its configured limits.
      keys: { ACME: { ...LIMITS, verifyRpm: 1 } },
    });
    t.after(() => rateLimiter.close());

    // The real limiter's report has no keyId field; echo the caller through a
    // thin wrapper so the route's identity is observable alongside its counts.
    const trackedLimiter = Object.create(rateLimiter);
    trackedLimiter.getUsage = async keyId => ({
      ...(await rateLimiter.getUsage(keyId)),
      keyId,
    });

    const app = await serve({
      config: jwtConfig(jwksUri),
      rateLimiter: trackedLimiter,
      extras: { audit: audit.audit },
    });

    try {
      for (const subject of ['Acme', 'acme']) {
        const headers = { authorization: `Bearer ${await signToken(subject)}` };

        const verified = await app.post('/verify', VALID_BODY, headers);
        assert.equal(verified.status, 200, `${subject}: verify must be admitted`);

        const usage = await app.get('/usage', headers);
        assert.equal(usage.status, 200);
        const body = await usage.json();
        assert.equal(body.keyId, subject);
        // Each spelling consumed its own verify bucket, and per-key config
        // lookup remains case-insensitive.
        assert.equal(body.verify_rpm, 1);
        assert.equal(body.limits.verify_rpm, 1);
      }

      for (const actor of ['Acme', 'acme']) {
        assert.ok(
          audit.records.some(record => record.event === 'verification' && record.actor === actor),
          `audit record must name the subject as issued: ${actor}`,
        );
      }
    } finally {
      await app.close();
      await close();
    }
  });
});
