/**
 * The disk mTLS resolver refuses a ref containing `..` at the boundary (#927).
 *
 * The guard used to reject a ref only when it held a path separator AND two
 * dots, so `..` alone, `a..b` or `x..` passed it and were read as file names
 * (`...crt`, `a..b.crt`). The normaliser check inside read() would have caught a
 * real climb, but the boundary gave a false sense that traversal was handled
 * there. Any `..` is now `invalid_ref`, before anything touches the disk.
 *
 * Each rejection test asserts the code, not just that something threw: an
 * unguarded ref also throws (`missing_cert`, because the file is absent), so
 * "it rejected" alone would not tell the old guard from the new one.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiskMtlsResolver, MtlsError } from '../src/webhooks/mtls.js';

describe('createDiskMtlsResolver ref guard', () => {
  let baseDir;
  let resolve;

  before(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'mtls-ref-'));
    await mkdir(join(baseDir, 'merchant'), { recursive: true });
    await writeFile(join(baseDir, 'merchant', 'acme.crt'), 'CERT');
    await writeFile(join(baseDir, 'merchant', 'acme.key'), 'KEY');
    await writeFile(join(baseDir, 'merchant', 'acme.ca.crt'), 'CA');
    // Files an unguarded `..`-shaped ref would otherwise be able to name.
    await writeFile(join(baseDir, '...crt'), 'DOTS-CERT');
    await writeFile(join(baseDir, '...key'), 'DOTS-KEY');
    resolve = createDiskMtlsResolver({ baseDir });
  });

  after(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  const rejected = async ref => {
    const err = await resolve(ref).then(
      () => assert.fail(`ref ${JSON.stringify(ref)} was accepted`),
      e => e,
    );
    assert.ok(err instanceof MtlsError, `expected MtlsError, got ${err}`);
    return err;
  };

  test('a normal ref still resolves, with its optional CA', async () => {
    assert.deepEqual(await resolve('merchant/acme'), { cert: 'CERT', key: 'KEY', ca: 'CA' });
  });

  for (const ref of [
    '..',
    '../x',
    '../../etc/passwd',
    'merchant/..',
    'merchant/../acme',
    'a..b',
    'x..',
    '..\\x',
    '....',
  ]) {
    test(`a ref containing ".." is rejected at the boundary: ${JSON.stringify(ref)}`, async () => {
      const err = await rejected(ref);
      assert.equal(err.code, 'invalid_ref');
    });
  }

  test('a bare ".." is not read as the file "...crt" that sits in baseDir', async () => {
    const err = await rejected('..');
    assert.equal(err.code, 'invalid_ref');
    assert.doesNotMatch(err.message, /no certificate/);
  });

  for (const ref of ['', undefined, null]) {
    test(`an empty ref is still invalid_ref: ${String(ref)}`, async () => {
      assert.equal((await rejected(ref)).code, 'invalid_ref');
    });
  }

  test('a single dot or a dotted name is not a traversal and still resolves', async () => {
    await writeFile(join(baseDir, 'merchant', 'v1.2.crt'), 'C2');
    await writeFile(join(baseDir, 'merchant', 'v1.2.key'), 'K2');
    assert.deepEqual(await resolve('merchant/v1.2'), { cert: 'C2', key: 'K2', ca: null });
  });
});
