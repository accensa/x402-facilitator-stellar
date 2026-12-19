/**
 * @file payment-schema-x402-version.test.js
 * @description The payment body schema bounds `x402Version` on both ends (#863).
 *
 * The field had `minimum: 1` and no maximum, so `10 ** 40` passed the schema and
 * reached the scheme, which answered with an upstream code instead of the
 * transport's `invalid_request`. The upper bound is the highest wire version
 * this release serves (2).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { serve, VALID_BODY } from './helpers/app.js';

describe('x402Version bounds (#863)', () => {
  test('a version far above the supported range is rejected as invalid_request', async () => {
    const app = await serve();
    try {
      for (const x402Version of [10 ** 40, 3]) {
        const verify = await app.post('/verify', { ...VALID_BODY, x402Version });
        assert.equal(verify.status, 400, `/verify accepted x402Version ${x402Version}`);
        const verifyJson = await verify.json();
        assert.equal(verifyJson.isValid, false);
        assert.equal(verifyJson.invalidReason, 'invalid_request');

        const settle = await app.post('/settle', { ...VALID_BODY, x402Version });
        assert.equal(settle.status, 400, `/settle accepted x402Version ${x402Version}`);
        const settleJson = await settle.json();
        assert.equal(settleJson.success, false);
        assert.equal(settleJson.errorReason, 'invalid_request');
      }
    } finally {
      await app.close();
    }
  });

  test('the supported versions still pass validation', async () => {
    const app = await serve();
    try {
      for (const x402Version of [1, 2]) {
        const res = await app.post('/verify', { ...VALID_BODY, x402Version });
        assert.equal(res.status, 200, `x402Version ${x402Version} was rejected`);
      }
    } finally {
      await app.close();
    }
  });

  test('a version below the minimum is still rejected', async () => {
    const app = await serve();
    try {
      const res = await app.post('/verify', { ...VALID_BODY, x402Version: 0 });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).invalidReason, 'invalid_request');
    } finally {
      await app.close();
    }
  });
});
