/**
 * One retry budget for a contended acquire (#890).
 *
 * withRedlock loops until acquireTimeoutMs. The Redlock client used to retry
 * inside each acquire() call as well, so every outer attempt could spend a
 * whole inner budget before the deadline was checked again, and a caller
 * could wait a multiple of the timeout. These tests pin the bound and the
 * one-attempt-per-call shape, and check that lock extension (which still uses
 * the client's retries) was not made single-shot along the way.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createDistributedLock, LockAcquireTimeoutError } from '../src/distributed-lock.js';

const isAcquire = script => script.includes('"exists"');
const isRelease = script => !isAcquire(script) && script.includes('del');

/** A node where every acquire loses to a holder that never lets go. */
function contendedNode() {
  return {
    status: 'ready',
    acquireAttempts: 0,
    async evalsha() {
      throw new Error('NOSCRIPT No matching script.');
    },
    async eval(script) {
      if (isAcquire(script)) this.acquireAttempts++;
      return 0;
    },
    async quit() {},
  };
}

/**
 * A healthy node whose FIRST extend call fails and every later one succeeds,
 * so an extension only survives if it is retried.
 */
function flakyExtendNode() {
  const locks = new Map();
  let extendCalls = 0;
  return {
    status: 'ready',
    get extendCalls() {
      return extendCalls;
    },
    async evalsha() {
      throw new Error('NOSCRIPT No matching script.');
    },
    async eval(script, _numKeys, args) {
      const [key, value, ttl] = args;
      const now = Date.now();
      const current = locks.get(key);
      const live = current && current.expireAt > now;
      if (isAcquire(script)) {
        if (live) return 0;
        locks.set(key, { value, expireAt: now + Number(ttl) });
        return 1;
      }
      if (isRelease(script)) {
        if (live && current.value === value) locks.delete(key);
        return 1;
      }
      extendCalls++;
      if (extendCalls === 1) return 0;
      if (live && current.value === value) {
        current.expireAt = now + Number(ttl);
        return 1;
      }
      return 0;
    },
    async quit() {},
  };
}

describe('contended acquire keeps one retry budget (#890)', () => {
  const acquireTimeoutMs = 400;
  const retryDelayMs = 20;
  // Slack for the last attempt, the final (capped) delay, timer granularity
  // and a loaded CI machine. The old nested budget overshot by roughly a
  // whole extra acquireTimeoutMs (21 inner attempts of 20-40ms each per outer
  // attempt), so this bound separates the two shapes.
  const slackMs = 150;

  test('LockAcquireTimeoutError arrives close to acquireTimeoutMs', async () => {
    const nodes = [contendedNode(), contendedNode(), contendedNode()];
    const lock = createDistributedLock({
      nodes: ['r1', 'r2', 'r3'],
      ttlMs: 30_000,
      acquireTimeoutMs,
      retryDelayMs,
      createClient: urls => urls.map((_, i) => nodes[i]),
    });

    const started = Date.now();
    await assert.rejects(
      lock.withLock('hot-key', async () => 'must-not-run'),
      LockAcquireTimeoutError,
    );
    const elapsed = Date.now() - started;

    assert.ok(
      elapsed >= acquireTimeoutMs,
      `gave up after ${elapsed}ms, before the ${acquireTimeoutMs}ms timeout`,
    );
    assert.ok(
      elapsed <= acquireTimeoutMs + slackMs,
      `waited ${elapsed}ms for a ${acquireTimeoutMs}ms timeout (bound ${acquireTimeoutMs + slackMs}ms)`,
    );
    await lock.quit();
  });

  test('each outer attempt is a single quorum attempt, paced by the retry delay', async () => {
    const nodes = [contendedNode(), contendedNode(), contendedNode()];
    const lock = createDistributedLock({
      nodes: ['r1', 'r2', 'r3'],
      ttlMs: 30_000,
      acquireTimeoutMs,
      retryDelayMs,
      createClient: urls => urls.map((_, i) => nodes[i]),
    });

    await assert.rejects(
      lock.withLock('hot-key', async () => {}),
      LockAcquireTimeoutError,
    );

    // Delays are retryDelayMs plus up to retryDelayMs of jitter, so the
    // attempt count over the window is bounded on both sides. The nested
    // budget made ~21 attempts per outer attempt and blew past the upper one.
    const attempts = nodes[0].acquireAttempts;
    const most = Math.ceil(acquireTimeoutMs / retryDelayMs) + 2;
    const fewest = Math.floor(acquireTimeoutMs / (2 * retryDelayMs + 20));
    assert.ok(attempts <= most, `${attempts} acquire attempts, expected at most ${most}`);
    assert.ok(attempts >= fewest, `${attempts} acquire attempts, expected at least ${fewest}`);
    for (const node of nodes) assert.equal(node.acquireAttempts, attempts);
    await lock.quit();
  });

  test('lock extension still retries a transient failure', async () => {
    const nodes = [flakyExtendNode(), flakyExtendNode(), flakyExtendNode()];
    const warns = [];
    const lock = createDistributedLock({
      nodes: ['r1', 'r2', 'r3'],
      // The extension tick runs every max(1000, ttl/3) ms; a 3s TTL keeps the
      // lock live across the first tick so only the injected failure matters.
      ttlMs: 3_000,
      acquireTimeoutMs,
      retryDelayMs,
      createClient: urls => urls.map((_, i) => nodes[i]),
      warn: m => warns.push(m),
    });

    const result = await lock.withLock('long-op', async () => {
      await new Promise(r => setTimeout(r, 1_200));
      return 'finished';
    });

    assert.equal(result, 'finished');
    assert.ok(nodes[0].extendCalls >= 2, 'the failed extension must have been retried');
    assert.ok(!warns.some(m => m.includes('lost lock')), `unexpected: ${warns.join('; ')}`);
    await lock.quit();
  });
});
