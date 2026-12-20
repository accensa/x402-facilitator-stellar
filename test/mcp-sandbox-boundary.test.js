/**
 * MCP worker-thread sandbox boundary tests (#915).
 *
 * Proves that the sandbox worker:
 * 1. Does NOT inherit parent `process.env` secrets by default.
 * 2. Exposes only keys explicitly listed in `allowedEnv`.
 * 3. Turns worker-side `process.exit(0)` and non-zero exits into clean
 *    rejections without terminating the parent process or hanging until timeout.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildWorkerEnv, createSandboxedTool, executeInSandbox } from '../src/mcp/security.js';
import { McpInputError } from '../src/mcp/sanitize.js';

const registryPath = fileURLToPath(new URL('./fixtures/sandbox-handlers.js', import.meta.url));

describe('MCP sandbox boundary (#915)', () => {
  test('buildWorkerEnv returns an empty env by default and respects allowlists', () => {
    const source = {
      STELLAR_SECRET_KEY: 'SSECRET',
      PUBLIC_FLAG: 'enabled',
      EMPTY_VAL: '',
    };

    assert.deepEqual(buildWorkerEnv(undefined, source), {});
    assert.deepEqual(buildWorkerEnv([], source), {});
    assert.deepEqual(buildWorkerEnv(['PUBLIC_FLAG', 'MISSING_KEY', 123, ''], source), {
      PUBLIC_FLAG: 'enabled',
    });
    assert.deepEqual(buildWorkerEnv(['EMPTY_VAL'], source), { EMPTY_VAL: '' });
  });

  test('worker cannot read parent process.env secrets by default', async t => {
    const prevSecret = process.env.X402_SANDBOX_TEST_SECRET;
    const prevAllowed = process.env.X402_SANDBOX_ALLOWED_VAR;
    process.env.X402_SANDBOX_TEST_SECRET = 'S-SUPER-SECRET-FACILITATOR-KEY';
    process.env.X402_SANDBOX_ALLOWED_VAR = 'public-config';
    t.after(() => {
      if (prevSecret === undefined) delete process.env.X402_SANDBOX_TEST_SECRET;
      else process.env.X402_SANDBOX_TEST_SECRET = prevSecret;
      if (prevAllowed === undefined) delete process.env.X402_SANDBOX_ALLOWED_VAR;
      else process.env.X402_SANDBOX_ALLOWED_VAR = prevAllowed;
    });

    const result = await executeInSandbox('readEnv', {}, { registryPath });
    assert.deepEqual(result.keys, []);
    assert.equal(result.secret, null);
    assert.equal(result.allowed, null);
  });

  test('worker receives only explicitly allowlisted env vars', async t => {
    const prevSecret = process.env.X402_SANDBOX_TEST_SECRET;
    const prevAllowed = process.env.X402_SANDBOX_ALLOWED_VAR;
    process.env.X402_SANDBOX_TEST_SECRET = 'S-SUPER-SECRET-FACILITATOR-KEY';
    process.env.X402_SANDBOX_ALLOWED_VAR = 'public-config';
    t.after(() => {
      if (prevSecret === undefined) delete process.env.X402_SANDBOX_TEST_SECRET;
      else process.env.X402_SANDBOX_TEST_SECRET = prevSecret;
      if (prevAllowed === undefined) delete process.env.X402_SANDBOX_ALLOWED_VAR;
      else process.env.X402_SANDBOX_ALLOWED_VAR = prevAllowed;
    });

    const result = await executeInSandbox(
      'readEnv',
      {},
      { registryPath, allowedEnv: ['X402_SANDBOX_ALLOWED_VAR'] },
    );
    assert.deepEqual(result.keys, ['X402_SANDBOX_ALLOWED_VAR']);
    assert.equal(result.allowed, 'public-config');
    assert.equal(result.secret, null);
  });

  test('createSandboxedTool strips parent env by default and forwards allowedEnv', async t => {
    const prevSecret = process.env.X402_SANDBOX_TEST_SECRET;
    const prevAllowed = process.env.X402_SANDBOX_ALLOWED_VAR;
    process.env.X402_SANDBOX_TEST_SECRET = 'S-SUPER-SECRET-FACILITATOR-KEY';
    process.env.X402_SANDBOX_ALLOWED_VAR = 'allowed-through-wrapper';
    t.after(() => {
      if (prevSecret === undefined) delete process.env.X402_SANDBOX_TEST_SECRET;
      else process.env.X402_SANDBOX_TEST_SECRET = prevSecret;
      if (prevAllowed === undefined) delete process.env.X402_SANDBOX_ALLOWED_VAR;
      else process.env.X402_SANDBOX_ALLOWED_VAR = prevAllowed;
    });

    const defaultTool = createSandboxedTool('readEnv', { registryPath });
    const defaultResult = await defaultTool({});
    assert.deepEqual(defaultResult.keys, []);
    assert.equal(defaultResult.secret, null);

    const allowlistedTool = createSandboxedTool('readEnv', {
      registryPath,
      allowedEnv: ['X402_SANDBOX_ALLOWED_VAR'],
    });
    const allowlistedResult = await allowlistedTool({});
    assert.deepEqual(allowlistedResult.keys, ['X402_SANDBOX_ALLOWED_VAR']);
    assert.equal(allowlistedResult.allowed, 'allowed-through-wrapper');
    assert.equal(allowlistedResult.secret, null);
  });

  test('process.exit(0) inside handler rejects promptly without hanging or killing parent', async () => {
    const started = Date.now();
    await assert.rejects(
      executeInSandbox('exitZero', {}, { registryPath, timeoutMs: 10000 }),
      err => {
        assert.ok(err instanceof McpInputError);
        assert.match(err.message, /exited before returning a result/);
        return true;
      },
    );
    assert.ok(
      Date.now() - started < 5000,
      'should reject on worker exit rather than waiting for timeout',
    );
  });

  test('non-zero process.exit inside handler rejects with exit code', async () => {
    await assert.rejects(
      executeInSandbox('exitNonZero', {}, { registryPath, timeoutMs: 10000 }),
      err => {
        assert.ok(err instanceof McpInputError);
        assert.match(err.message, /exited with code 7/);
        return true;
      },
    );
  });
});
