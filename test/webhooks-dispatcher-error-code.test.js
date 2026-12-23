import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  deliverWebhook,
  createWebhookDispatcher,
  TRANSPORT_ERROR_CODE,
} from '../src/webhooks/dispatcher.js';

// deliverWebhook reports why a failed delivery failed (#937). `status` stays the last
// HTTP status received (null when no attempt got a response) and `errorCode` names
// the last attempt's transport failure, so a caller can tell a refused connection
// from a 5xx without reading the warn() text.

const URL = 'https://receiver.example/hook';

function codedError(message, code, { onCause = false } = {}) {
  const err = new Error(message);
  if (onCause) err.cause = Object.assign(new Error('cause'), { code });
  else err.code = code;
  return err;
}

async function deliver(fetchImpl, maxAttempts = 3) {
  let calls = 0;
  const result = await deliverWebhook({
    url: URL,
    body: { ok: 1 },
    maxAttempts,
    baseBackoffMs: 1,
    warn: () => {},
    fetchImpl: async (...args) => {
      calls++;
      return fetchImpl(calls, ...args);
    },
  });
  return { result, calls };
}

describe('deliverWebhook names the last failure (#937)', () => {
  test('every attempt throwing reports the last error code, not a bare null', async () => {
    const { result, calls } = await deliver(() => {
      throw codedError('connect ECONNREFUSED', 'ECONNREFUSED');
    });
    assert.equal(calls, 3, 'the retry count is unchanged');
    assert.deepEqual(result, { delivered: false, status: null, errorCode: 'ECONNREFUSED' });
  });

  test('an undici error reports the code on its cause', async () => {
    const { result } = await deliver(() => {
      throw codedError('fetch failed', 'UND_ERR_SOCKET', { onCause: true });
    });
    assert.deepEqual(result, { delivered: false, status: null, errorCode: 'UND_ERR_SOCKET' });
  });

  test('an error with no code reports the transport_error sentinel', async () => {
    const { result } = await deliver(() => {
      throw new Error('socket hang up');
    });
    assert.equal(TRANSPORT_ERROR_CODE, 'transport_error');
    assert.deepEqual(result, { delivered: false, status: null, errorCode: 'transport_error' });
  });

  test('a non-Error throw still reports the sentinel', async () => {
    const { result } = await deliver(() => Promise.reject(undefined));
    assert.deepEqual(result, { delivered: false, status: null, errorCode: 'transport_error' });
  });

  test('the code is from the last attempt', async () => {
    const codes = ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'];
    const { result } = await deliver(call => {
      throw codedError('failed', codes[call - 1]);
    });
    assert.equal(result.errorCode, 'ECONNREFUSED');
  });

  test('a 5xx still reports its status, with no error code', async () => {
    const { result, calls } = await deliver(() => ({ status: 503 }));
    assert.equal(calls, 3);
    assert.deepEqual(result, { delivered: false, status: 503, errorCode: null });
  });

  test('a 5xx followed by a throw reports both the status and the code', async () => {
    const { result } = await deliver(call => {
      if (call === 1) return { status: 502 };
      throw codedError('reset', 'ECONNRESET');
    });
    assert.deepEqual(result, { delivered: false, status: 502, errorCode: 'ECONNRESET' });
  });

  test('a throw followed by a 5xx clears the code', async () => {
    const { result } = await deliver(call => {
      if (call < 3) throw codedError('reset', 'ECONNRESET');
      return { status: 500 };
    });
    assert.deepEqual(result, { delivered: false, status: 500, errorCode: null });
  });

  test('a successful delivery keeps its shape', async () => {
    const { result } = await deliver(call => {
      if (call === 1) throw codedError('reset', 'ECONNRESET');
      return { status: 200 };
    });
    assert.deepEqual(result, { delivered: true, status: 200 });
  });

  test('a rejected certificate carries its code and stops at once', async () => {
    const { result, calls } = await deliver(() => {
      throw codedError('fetch failed', 'SELF_SIGNED_CERT_IN_CHAIN', { onCause: true });
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, {
      delivered: false,
      status: null,
      errorCode: 'SELF_SIGNED_CERT_IN_CHAIN',
      certificateRejected: true,
    });
  });
});

describe('publish names the transport code in its error (#937)', () => {
  test('a coded transport failure is named after "transport error"', async () => {
    const dispatcher = await createWebhookDispatcher({
      baseBackoffMs: 1,
      warn: () => {},
      fetchImpl: async () => {
        throw codedError('connect ECONNREFUSED', 'ECONNREFUSED');
      },
    });
    await assert.rejects(
      () => dispatcher.publish({ id: 'evt', type: 'settlement.completed', url: URL }),
      {
        message:
          'webhook delivery to https://receiver.example/hook failed after retries ' +
          '(last status transport error (ECONNREFUSED))',
      },
    );
  });
});
