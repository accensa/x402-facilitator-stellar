/**
 * JWT verifier requires explicit issuer and audience claims (#914).
 *
 * Without both `issuer` and `audience`, any token signed by a key in the JWKS
 * (including a token minted for another product at the same identity provider)
 * would pass verification. `createJwtVerifier` and `createAuthMiddlewareWithJwt`
 * must refuse to start without non-empty `issuer` and `audience` values, and
 * tokens with mismatched or missing `iss`/`aud` must be rejected.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createJwtVerifier, createAuthMiddlewareWithJwt } from '../src/auth-http.js';
import { serve, testConfig, VALID_BODY } from './helpers/app.js';

const ISSUER = 'https://auth.example.com';
const AUDIENCE = 'x402-facilitator';

async function startJwks() {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'k1';
  publicJwk.alg = 'EdDSA';
  publicJwk.use = 'sig';

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const jwksUri = `http://127.0.0.1:${server.address().port}/jwks.json`;

  async function signToken({ iss = ISSUER, aud = AUDIENCE, sub = 'user-1' } = {}) {
    let jwt = new SignJWT({ sub, scp: ['settle'] })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuedAt()
      .setExpirationTime('5m');
    if (iss !== null) jwt = jwt.setIssuer(iss);
    if (aud !== null) jwt = jwt.setAudience(aud);
    return jwt.sign(privateKey);
  }

  return { server, jwksUri, signToken };
}

describe('JWT verifier requires issuer and audience (#914)', () => {
  test('createJwtVerifier throws when issuer is missing, null, blank, or invalid array', () => {
    const uri = 'https://auth.example.com/.well-known/jwks.json';
    for (const badIssuer of [undefined, null, '', '   ', [], ['']]) {
      assert.throws(
        () => createJwtVerifier(uri, { issuer: badIssuer, audience: AUDIENCE }),
        /issuer/i,
      );
    }
    assert.throws(() => createJwtVerifier(uri), /issuer/i);
  });

  test('createJwtVerifier throws when audience is missing, null, blank, or invalid array', () => {
    const uri = 'https://auth.example.com/.well-known/jwks.json';
    for (const badAudience of [undefined, null, '', '   ', [], ['  ']]) {
      assert.throws(
        () => createJwtVerifier(uri, { issuer: ISSUER, audience: badAudience }),
        /audience/i,
      );
    }
  });

  test('createAuthMiddlewareWithJwt refuses to start JWT verifier without issuer or audience', () => {
    const audit = () => {};
    assert.throws(
      () =>
        createAuthMiddlewareWithJwt({
          config: {
            apiKeys: [],
            jwt: { jwksUri: 'https://auth.example.com/jwks.json', audience: AUDIENCE },
          },
          audit,
        }),
      /issuer/i,
    );
    assert.throws(
      () =>
        createAuthMiddlewareWithJwt({
          config: {
            apiKeys: [],
            jwt: { jwksUri: 'https://auth.example.com/jwks.json', issuer: ISSUER },
          },
          audit,
        }),
      /audience/i,
    );
  });

  test('rejects tokens signed by the same JWKS key for a different audience or issuer', async () => {
    const { server, jwksUri, signToken } = await startJwks();
    const app = await serve({
      config: {
        ...testConfig({ apiKeys: [] }),
        jwt: {
          jwksUri,
          issuer: ISSUER,
          audience: AUDIENCE,
        },
      },
    });

    try {
      const wrongAud = await signToken({ aud: 'other-product' });
      const wrongIss = await signToken({ iss: 'https://other-idp.example.com' });
      const missingAud = await signToken({ aud: null });
      const valid = await signToken();

      for (const badToken of [wrongAud, wrongIss, missingAud]) {
        const res = await app.post('/verify', VALID_BODY, {
          authorization: `Bearer ${badToken}`,
        });
        assert.equal(res.status, 401);
        const body = await res.json();
        assert.equal(body.invalidReason, 'invalid_token');
      }

      const okRes = await app.post('/verify', VALID_BODY, {
        authorization: `Bearer ${valid}`,
      });
      assert.equal(okRes.status, 200);
    } finally {
      await app.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('accepts array-valued issuer and audience allowlists', async () => {
    const { server, jwksUri, signToken } = await startJwks();
    try {
      const verifier = createJwtVerifier(jwksUri, {
        issuer: [ISSUER, 'https://backup.example.com'],
        audience: [AUDIENCE, 'x402-facilitator-v2'],
      });
      const token = await signToken({
        iss: 'https://backup.example.com',
        aud: 'x402-facilitator-v2',
      });
      const payload = await verifier.verifyToken(token);
      assert.equal(payload.sub, 'user-1');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
