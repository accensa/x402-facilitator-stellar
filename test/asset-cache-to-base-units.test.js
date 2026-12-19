/**
 * toBaseUnits must reject a malformed amount with a named error (#862).
 *
 * The only input check asked for a string, so "1.2.3", "1e7" and "abc" reached
 * BigInt and surfaced as a raw `SyntaxError: Cannot convert ... to a BigInt`.
 * The caller now gets an error that names the amount and the expected shape.
 * Valid values, including a negative one, must still convert exactly.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAssetDecimalsCache } from '../src/asset-cache.js';

const cache = createAssetDecimalsCache({ preloaded: new Map([['native', 7]]) });
const { toBaseUnits } = cache;

describe('toBaseUnits: malformed amounts (#862)', () => {
  for (const bad of ['1.2.3', '1e7', 'abc']) {
    test(`"${bad}" throws an error that names the amount, not a raw SyntaxError`, async () => {
      await assert.rejects(
        () => toBaseUnits(bad, 'native'),
        err => {
          assert.ok(!(err instanceof SyntaxError), 'must not leak the BigInt SyntaxError');
          assert.match(err.message, new RegExp(`Amount "${bad}" is not a valid decimal`));
          assert.match(err.message, /expected/);
          return true;
        },
      );
    });
  }

  test('valid decimal strings still convert exactly', async () => {
    assert.equal(await toBaseUnits('10', 'native'), '100000000');
    assert.equal(await toBaseUnits('1.5', 'native'), '15000000');
    assert.equal(await toBaseUnits('0.0000001', 'native'), '1');
  });

  test('a negative value still converts', async () => {
    assert.equal(await toBaseUnits('-1.5', 'native'), '-15000000');
  });

  test('a BigInt is passed through unchanged', async () => {
    assert.equal(await toBaseUnits(42n, 'native'), '42');
  });
});
