import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { exportJWK, SignJWT } from 'jose';
import { verifyApiKey, createAuthMiddleware } from '../src/auth.js';
import { createJwtVerifier, createAuthMiddlewareWithJwt } from '../src/auth-http.js';
import { testConfig, TEST_SECRET } from './helpers/app.js';

function reply() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    header(k, v) {
      this.headers[k] = v;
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

describe('verifyApiKey (#968)', () => {
  const keys = [
    {
      id: 'admin',
      hash: createHash('sha256').update(TEST_SECRET).digest(),
      revoked: false,
      expiresAt: Date.now() + 60_000,
    },
  ];
  test('accepts valid Bearer and raw keys, returns uppercased id via middleware', () => {
    assert.deepEqual(verifyApiKey(`Bearer ${TEST_SECRET}`, keys), { valid: true, keyId: 'admin' });
    assert.deepEqual(verifyApiKey(TEST_SECRET, keys), { valid: true, keyId: 'admin' });
  });
  test('classifies missing, malformed, invalid, revoked and expired keys', () => {
    assert.equal(verifyApiKey(undefined, keys).reason, 'missing_auth_header');
    assert.equal(verifyApiKey('Bearer', keys).reason, 'malformed_auth_header');
    assert.equal(verifyApiKey('Bearer a b', keys).reason, 'malformed_auth_header');
    assert.equal(verifyApiKey('Basic abc', keys).reason, 'malformed_auth_header');
    assert.equal(verifyApiKey('Bearer wrong-secret', keys).reason, 'invalid_api_key');
    assert.equal(
      verifyApiKey(`Bearer ${TEST_SECRET}`, [{ ...keys[0], revoked: true }]).reason,
      'revoked_api_key',
    );
    assert.equal(
      verifyApiKey(`Bearer ${TEST_SECRET}`, keys, keys[0].expiresAt).reason,
      'expired_api_key',
    );
  });
});

describe('createAuthMiddleware (#969)', () => {
  test('passes in open mode and sets keyId on valid API key', async () => {
    const open = createAuthMiddleware({ config: { apiKeys: [] }, audit: () => {} });
    const req = { headers: {} };
    assert.equal(await open.requireApiKey(req, reply()), undefined);
    const audit = [];
    const mw = createAuthMiddleware({
      config: {
        apiKeys: [{ id: 'svc-Prod', hash: createHash('sha256').update(TEST_SECRET).digest() }],
      },
      audit: (e, f) => audit.push({ e, f }),
    });
    const authed = { headers: { authorization: `Bearer ${TEST_SECRET}` }, span: {} };
    await mw.requireApiKey(authed, reply());
    assert.equal(authed.keyId, 'svc-Prod');
    assert.equal(authed.span.keyId, 'svc-Prod');
  });
  test('rejects missing/invalid keys with WWW-Authenticate and audits failure', async () => {
    const audit = [];
    const mw = createAuthMiddleware({
      config: testConfig({ apiKeys: [`admin:${TEST_SECRET}`] }),
      audit: (e, f) => audit.push({ e, f }),
    });
    const r = reply();
    const res = await mw.requireApiKey({ headers: {}, ip: '127.0.0.1' }, r);
    assert.equal(res, r);
    assert.equal(r.statusCode, 401);
    assert.equal(r.headers['WWW-Authenticate'], 'Bearer');
    assert.equal(r.body.reason, 'missing_auth_header');
    assert.equal(audit[0].f.reason, 'missing_auth_header');
    const strict = createAuthMiddleware({ config: testConfig(), audit: () => {} });
    const sr = reply();
    await strict.requireApiKeyStrict({ headers: {} }, sr);
    assert.equal(sr.statusCode, 401);
    assert.equal(sr.body.invalidReason, 'open_mode_usage_forbidden');
  });
});

describe('JWT verifier and middleware (#966, #967)', () => {
  let server, jwksUri, privateKey;
  before(async () => {
    const { privateKey: sk, publicKey } = generateKeyPairSync('ed25519');
    privateKey = sk;
    const jwk = await exportJWK(publicKey);
    server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [{ ...jwk, kid: 'test-key', alg: 'EdDSA', use: 'sig' }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    jwksUri = `http://127.0.0.1:${server.address().port}/jwks`;
  });
  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  async function sign(claims = {}, opts = {}) {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test-key' })
      .setIssuer(opts.issuer ?? 'issuer-a')
      .setAudience(opts.audience ?? 'aud-a')
      .setSubject(opts.subject ?? 'svc-1');
    if (opts.expired) jwt.setExpirationTime('-5m');
    else jwt.setExpirationTime('5m');
    return jwt.sign(privateKey);
  }

  test('createJwtVerifier verifies signature, claims, scopes and rejects failures', async () => {
    const verifier = createJwtVerifier(jwksUri, {
      issuer: 'issuer-a',
      audience: 'aud-a',
      requiredScopes: ['pay'],
      clockTolerance: 0,
    });
    const token = await sign({ scope: 'read pay' });
    const payload = await verifier.verifyToken(token);
    assert.equal(payload.sub, 'svc-1');
    const extracted = await verifier.verifyAndExtractScopes(token);
    assert.deepEqual(extracted.scopes, ['read', 'pay']);

    const scp = await sign({ scp: ['pay', 'read'] });
    assert.deepEqual((await verifier.verifyAndExtractScopes(scp)).scopes, ['pay', 'read']);

    const scopeArray = await sign({ scope: ['read', 'pay'] });
    assert.deepEqual((await verifier.verifyAndExtractScopes(scopeArray)).scopes, ['read', 'pay']);

    const scpString = await sign({ scp: 'read pay' });
    assert.deepEqual((await verifier.verifyAndExtractScopes(scpString)).scopes, ['read', 'pay']);

    const bothClaims = await sign({ scope: 'read', scp: ['pay'] });
    assert.deepEqual((await verifier.verifyAndExtractScopes(bothClaims)).scopes, ['pay']);

    const missingScope = await sign({ scope: 'read' });
    await assert.rejects(
      () => verifier.verifyAndExtractScopes(missingScope),
      /missing_required_scope: pay/,
    );
    const wrongIssuer = await sign({ scope: 'pay' }, { issuer: 'other' });
    await assert.rejects(
      () => verifier.verifyToken(wrongIssuer),
      /issuer|JWTClaimValidationFailed/i,
    );
    const wrongAudience = await sign({ scope: 'pay' }, { audience: 'other' });
    await assert.rejects(
      () => verifier.verifyToken(wrongAudience),
      /audience|JWTClaimValidationFailed/i,
    );
    const expired = await sign({ scope: 'pay' }, { expired: true });
    await assert.rejects(() => verifier.verifyToken(expired), /exp/i);
  });

  test('createAuthMiddlewareWithJwt accepts JWT, keeps API keys, rejects bad JWTs and enforces scopes', async () => {
    const audit = [];
    const config = {
      ...testConfig({ apiKeys: [`admin:${TEST_SECRET}`] }),
      jwt: {
        jwksUri,
        issuer: 'issuer-a',
        audience: 'aud-a',
        requiredScopes: ['pay'],
        clockTolerance: 0,
      },
    };
    const mw = createAuthMiddlewareWithJwt({ config, audit: (e, f) => audit.push({ e, f }) });
    const r = reply();
    const token = await sign({ scope: 'pay', azp: 'client' });
    const req = { headers: { authorization: `Bearer ${token}` }, ip: '127.0.0.1', span: {} };
    await mw.requireApiKey(req, r);
    assert.equal(r.statusCode, 200);
    // JWT subject stays as issued; only the API-key path uppercases (#912).
    assert.equal(req.keyId, 'svc-1');
    assert.deepEqual(req.scopes, ['pay']);
    assert.equal(req.jwtPayload.sub, 'svc-1');

    const scopeReply = reply();
    const allowed = await mw.requireScope('pay')(req, scopeReply);
    assert.equal(allowed, undefined);
    assert.equal(scopeReply.statusCode, 200);
    const deniedReply = reply();
    await mw.requireScope('settle')(req, deniedReply);
    assert.equal(deniedReply.statusCode, 403);
    assert.equal(deniedReply.body.reason, 'insufficient_scope');
    assert.equal(audit.at(-1).f.reason, 'insufficient_scope');

    const apiKeyReq = { headers: { authorization: `Bearer ${TEST_SECRET}` }, ip: '127.0.0.1' };
    const apiKeyReply = reply();
    await mw.requireApiKey(apiKeyReq, apiKeyReply);
    assert.equal(apiKeyReply.statusCode, 200);
    assert.equal(apiKeyReq.keyId, 'ADMIN');

    const badReq = { headers: { authorization: 'Bearer not.a.jwt' }, ip: '127.0.0.1' };
    const badReply = reply();
    await mw.requireApiKey(badReq, badReply);
    assert.equal(badReply.statusCode, 401);
    assert.equal(badReply.body.isValid, false);
    assert.equal(badReply.body.reason, 'invalid_token');
    assert.equal(
      audit.some(a => a.e === 'auth_failure' && a.f.reason === 'invalid_token'),
      true,
    );

    const missing = reply();
    await mw.requireApiKey({ headers: {}, ip: '127.0.0.1' }, missing);
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.body.reason, 'missing_auth_header');

    const strict = createAuthMiddlewareWithJwt({ config: testConfig(), audit: () => {} });
    const strictReply = reply();
    await strict.requireApiKeyStrict({ headers: {} }, strictReply);
    assert.equal(strictReply.statusCode, 401);
    assert.equal(strictReply.body.invalidReason, 'open_mode_usage_forbidden');
  });
});
