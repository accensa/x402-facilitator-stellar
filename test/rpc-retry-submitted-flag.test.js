/**
 * The request store's `submitted` flag follows the dial, not the entry (#933).
 *
 * The flag lets a settle that times out be reported as "submitted, outcome
 * unknown" instead of "failed". It used to be set the moment a sendTransaction
 * body was recognised, so a request that never left the process (connection
 * refused, DNS failure) was still reported as submitted.
 *
 * The order now: mark the request just before the dial, so a timeout while the
 * broadcast is in flight still counts; undo that mark only when the dial fails
 * in a way that proves nothing was written (refused, name not resolved, connect
 * timeout). A reset or socket error may have come after the write, so it keeps
 * the mark. The retry count and the breaker bypass for broadcasts are unchanged.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installRpcRetry } from '../src/rpc-retry.js';
import { transportError, scriptedFetch, failingFetch } from './helpers/rpc-fetch.js';
import { requestState } from '../src/request-state.js';

const REAL_FETCH = globalThis.fetch;

const SEND = {
  method: 'POST',
  body: JSON.stringify({ method: 'sendTransaction', params: {} }),
};

function installFast(options = {}) {
  return installRpcRetry({ attempts: 3, baseDelayMs: 1, forceIpv4: false, ...options });
}

/** Runs one broadcast inside a request store shaped like app.js's. */
async function broadcast(store) {
  return requestState.run(store, () => globalThis.fetch('http://rpc.invalid', SEND));
}

beforeEach(() => {
  globalThis.fetch = REAL_FETCH;
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

describe('a broadcast that never left the process is not submitted', () => {
  for (const code of ['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']) {
    test(`${code} on every attempt leaves the flag false`, async () => {
      const store = { submitted: false };
      const stub = failingFetch(code);
      globalThis.fetch = stub;
      installFast({ attempts: 3 });

      await assert.rejects(
        () => broadcast(store),
        err => err.code === code,
      );

      assert.equal(store.submitted, false);
      // ENOTFOUND is not in the retryable set, so it is dialled once, as before.
      assert.equal(stub.calls, code === 'ENOTFOUND' ? 1 : 3, 'the retry count is unchanged');
    });
  }

  test('the refusal is read from error.cause.code too, as undici raises it', async () => {
    const store = { submitted: false };
    globalThis.fetch = scriptedFetch(
      transportError('ECONNREFUSED', { onCause: true }),
      transportError('ECONNREFUSED', { onCause: true }),
      transportError('ECONNREFUSED', { onCause: true }),
    );
    installFast({ attempts: 3 });

    await assert.rejects(() => broadcast(store));
    assert.equal(store.submitted, false);
  });

  test('a store with no flag yet is left without one, not set to undefined-true', async () => {
    const store = {};
    globalThis.fetch = failingFetch('ECONNREFUSED');
    installFast({ attempts: 2 });

    await assert.rejects(() => broadcast(store));
    assert.equal(store.submitted, undefined);
  });
});

describe('a broadcast that may have been written is submitted', () => {
  test('a successful send sets the flag', async () => {
    const store = { submitted: false };
    globalThis.fetch = scriptedFetch(new Response('ok'));
    installFast();

    await broadcast(store);
    assert.equal(store.submitted, true);
  });

  test('a refusal followed by a successful send ends submitted', async () => {
    const store = { submitted: false };
    globalThis.fetch = scriptedFetch(transportError('ECONNREFUSED'), new Response('ok'));
    installFast();

    await broadcast(store);
    assert.equal(store.submitted, true);
  });

  test('the flag is already true while the broadcast is in flight', async () => {
    const store = { submitted: false };
    let seenInFlight;
    globalThis.fetch = async () => {
      seenInFlight = store.submitted;
      return new Response('ok');
    };
    installFast();

    await broadcast(store);
    assert.equal(seenInFlight, true, 'a timeout during the dial must still count as submitted');
  });

  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', 'ETIMEDOUT']) {
    test(`${code} on every attempt keeps the flag set: the bytes may have been written`, async () => {
      const store = { submitted: false };
      globalThis.fetch = failingFetch(code);
      installFast({ attempts: 2 });

      await assert.rejects(() => broadcast(store));
      assert.equal(store.submitted, true);
    });
  }

  test('a reset followed by a refusal keeps the flag: the first attempt may have sent', async () => {
    const store = { submitted: false };
    globalThis.fetch = scriptedFetch(
      transportError('ECONNRESET'),
      transportError('ECONNREFUSED'),
      transportError('ECONNREFUSED'),
    );
    installFast({ attempts: 3 });

    await assert.rejects(() => broadcast(store));
    assert.equal(store.submitted, true);
  });

  test('a refusal does not clear a flag an earlier send in the same request set', async () => {
    const store = { submitted: true };
    globalThis.fetch = failingFetch('ECONNREFUSED');
    installFast({ attempts: 2 });

    await assert.rejects(() => broadcast(store));
    assert.equal(store.submitted, true);
  });
});

describe('what did not change', () => {
  test('a request that is not a sendTransaction never touches the flag', async () => {
    const store = { submitted: false };
    globalThis.fetch = failingFetch('ECONNREFUSED');
    installFast({ attempts: 2 });

    await assert.rejects(() =>
      requestState.run(store, () =>
        globalThis.fetch('http://rpc.invalid', {
          method: 'POST',
          body: JSON.stringify({ method: 'getHealth' }),
        }),
      ),
    );
    assert.equal(store.submitted, false);
  });

  test('an open breaker still does not fast-fail a broadcast', async () => {
    const store = { submitted: false };
    const stub = scriptedFetch(
      transportError('ECONNREFUSED'),
      transportError('ECONNREFUSED'),
      new Response('ok'),
    );
    globalThis.fetch = stub;
    installFast({ attempts: 3, threshold: 1, cooldownMs: 60_000 });

    const res = await broadcast(store);
    assert.equal(await res.text(), 'ok');
    assert.equal(stub.calls, 3, 'the broadcast dials through the open breaker');
    assert.equal(store.submitted, true);
  });
});
