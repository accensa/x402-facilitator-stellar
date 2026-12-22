/**
 * JWT Bearer dispatch against a configured dotted API key (#658, #908).
 *
 * A dotted secret cannot be told apart from a JWT by shape. Once a JWT
 * verifier is configured, a Bearer token containing a dot goes to the JWT
 * check and a failure is final: it must not be retried as an API key (#908).
 * Without a JWT verifier, the API-key path still accepts a configured dotted key.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { SignJWT } from 'jose';
import { serve, testConfig, VALID_BODY } from './helpers/app.js';

const DOTTED_KEY = 's3cret.dotted.key.0123456789abcdefghijklmnop';
const UNCONFIGURED_DOTTED_KEY = 'other.dotted.key.9876543210abcdefghijklmnop';
const JWT_ISSUER = 'https://auth.example.com';
const JWT_AUDIENCE = 'x402-facilitator';

function authConfig(apiKeys, jwt) {
  return { ...testConfig({ apiKeys }), jwt };
}

async function startJwksServer() {
  const keys = crypto.generateKeyPairSync('ed25519');
  const publicJwk = keys.publicKey.export({ format: 'jwk' });
  const privateJwk = keys.privateKey.export({ format: 'jwk' });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const jwksUri = `http://127.0.0.1:${server.address().port}/jwks.json`;
  const token = await new SignJWT({
    sub: 'admin',
    iss: JWT_ISSUER,
    aud: JWT_AUDIENCE,
    scp: ['settle'],
  })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateJwk);
  return { server, jwksUri, token };
}

describe('JWT Bearer dispatch with a dotted configured key (#658)', () => {
  test('a configured API key containing a dot authenticates without a JWT verifier', async () => {
    const app = await serve({
      config: testConfig({ apiKeys: [`admin:${DOTTED_KEY}`] }),
    });
    try {
      const res = await app.post('/verify', VALID_BODY, { authorization: `Bearer ${DOTTED_KEY}` });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { isValid: true });
    } finally {
      await app.close();
    }
  });

  test('a configured dotted key is refused rather than retried after JWT failure', async () => {
    const app = await serve({
      config: authConfig([`admin:${DOTTED_KEY}`], {
        jwksUri: 'http://127.0.0.1:1/jwks.json',
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      }),
    });
    try {
      const res = await app.post('/verify', VALID_BODY, { authorization: `Bearer ${DOTTED_KEY}` });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.isValid, false);
      assert.equal(body.invalidReason, 'invalid_token');
    } finally {
      await app.close();
    }
  });

  test('a genuine JWT still verifies with its keyId and required scopes', async () => {
    const { server, jwksUri, token } = await startJwksServer();
    const app = await serve({
      config: authConfig([], {
        jwksUri,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        requiredScopes: ['settle'],
      }),
    });
    try {
      const res = await app.get('/usage', { authorization: `Bearer ${token}` });
      assert.equal(res.status, 200);
      const usage = await res.json();
      // The JWT subject is opaque and case-sensitive; unlike an API-key id,
      // it is not normalised (#912).
      assert.equal(usage.keyId, 'admin');
    } finally {
      await app.close();
      await new Promise(resolve => server.close(() => resolve()));
    }
  });

  test('an unconfigured dotted secret is still rejected with 401', async () => {
    const app = await serve({
      config: authConfig([`admin:${DOTTED_KEY}`], {
        jwksUri: 'http://127.0.0.1:1/jwks.json',
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      }),
    });
    try {
      const res = await app.post('/verify', VALID_BODY, {
        authorization: `Bearer ${UNCONFIGURED_DOTTED_KEY}`,
      });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.isValid, false);
      assert.equal(body.invalidReason, 'invalid_token');
    } finally {
      await app.close();
    }
  });
});
