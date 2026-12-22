/**
 * Issue #911 - a missing scope is signalled by a typed error, not by message text.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  createAuthMiddlewareWithJwt,
  createJwtVerifier,
  MissingScopeError,
} from '../src/auth-http.js';
import { testConfig } from './helpers/app.js';

const ISSUER = 'issuer-a';
const AUDIENCE = 'aud-a';

function reply() {
  return {
    statusCode: 200,
    body: undefined,
    header() {
      return this;
    },
    code(c) {
      this.statusCode = c;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
  };
}

describe('typed missing-scope error (#911)', () => {
  let server;
  let baseUrl;
  let privateKey;

  before(async () => {
    const keys = await generateKeyPair('EdDSA');
    privateKey = keys.privateKey;
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'EdDSA', use: 'sig' };
    server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise(resolve => server.close(resolve)));

  const sign = scope =>
    new SignJWT({ scope })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('5m')
      .sign(privateKey);

  async function authenticate(jwksUri, token) {
    const { requireApiKey } = createAuthMiddlewareWithJwt({
      config: {
        ...testConfig({ apiKeys: [] }),
        jwt: { jwksUri, issuer: ISSUER, audience: AUDIENCE, requiredScopes: ['pay'] },
      },
      audit: () => {},
    });
    const res = reply();
    await requireApiKey({ headers: { authorization: `Bearer ${token}` }, ip: '127.0.0.1' }, res);
    return res;
  }

  test('the verifier throws MissingScopeError carrying every required scope', async () => {
    const verifier = createJwtVerifier(`${baseUrl}/jwks`, {
      issuer: ISSUER,
      audience: AUDIENCE,
      requiredScopes: ['read', 'pay', 'settle'],
    });

    const token = await sign('read');
    await assert.rejects(
      () => verifier.verifyAndExtractScopes(token),
      err => {
        assert.ok(err instanceof MissingScopeError);
        assert.deepEqual(err.requiredScopes, ['read', 'pay', 'settle']);
        return true;
      },
    );
  });

  test('the hook answers a missing scope with insufficient_scope', async () => {
    const res = await authenticate(`${baseUrl}/jwks`, await sign('read'));

    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, {
      isValid: false,
      invalidReason: 'insufficient_scope',
      invalidMessage: 'unauthorized',
      reason: 'insufficient_scope',
    });
  });

  test('an unrelated error with the same message text is invalid_token', async t => {
    const get = t.mock.method(http, 'get', () => {
      throw new Error('missing_required_scope: pay');
    });
    syncBuiltinESMExports();
    try {
      // A URI no other test uses, so the key set is fetched rather than cached.
      const res = await authenticate(`${baseUrl}/jwks-unreachable`, await sign('pay'));

      assert.equal(get.mock.callCount(), 1);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.reason, 'invalid_token');
      assert.equal(res.body.invalidReason, 'invalid_token');
    } finally {
      get.mock.restore();
      syncBuiltinESMExports();
    }
  });
});
