/**
 * A stopped credential manager says so (#932).
 *
 * `getCredentials()` on a stopped manager returns whatever is cached, which is
 * `null` when it was stopped before the first fetch. A pool that asks during
 * shutdown used to get that `null` with nothing to tell it apart from a failure
 * and went on to build a connection with no username. `isStopped()` is the
 * signal. `getCredentials()` itself keeps its graceful degrade: it does not
 * throw and does not fetch once stopped.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabaseCredentialManager } from '../src/vault/creds.js';

const lease = { username: 'db-user', password: 'secret', leaseDurationSec: 60 };

function manager({ fetchCredentials = async () => lease } = {}) {
  let fetches = 0;
  const mgr = createDatabaseCredentialManager({
    fetchCredentials: async () => {
      fetches++;
      return fetchCredentials();
    },
    warn: () => {},
    now: () => 0,
  });
  return { mgr, fetches: () => fetches };
}

describe('credential manager stopped state', () => {
  test('a live manager is not stopped, before or after its first fetch', async () => {
    const { mgr } = manager();
    assert.equal(mgr.isStopped(), false);
    const creds = await mgr.getCredentials();
    assert.equal(creds.username, 'db-user');
    assert.equal(mgr.isStopped(), false);
  });

  test('stopped before the first fetch: null result, and isStopped says why', async () => {
    const { mgr, fetches } = manager();
    mgr.stop();

    assert.equal(await mgr.getCredentials(), null);
    assert.equal(mgr.isStopped(), true);
    assert.equal(fetches(), 0, 'a stopped manager must not reach Vault');
  });

  test('a null from a stopped manager is told apart from a failed first fetch', async () => {
    const failing = manager({
      fetchCredentials: async () => {
        throw new Error('Vault unavailable');
      },
    });
    // The failure case rejects rather than returning null, and is not "stopped".
    await assert.rejects(() => failing.mgr.getCredentials(), /Vault unavailable/);
    assert.equal(failing.mgr.isStopped(), false);

    const stopped = manager();
    stopped.mgr.stop();
    assert.equal(await stopped.mgr.getCredentials(), null);
    assert.equal(stopped.mgr.isStopped(), true);
  });

  test('stopped after a fetch: cached credentials still returned (graceful degrade)', async () => {
    const { mgr, fetches } = manager();
    const original = await mgr.getCredentials();
    mgr.stop();

    assert.strictEqual(await mgr.getCredentials(), original);
    assert.equal(mgr.isStopped(), true);
    assert.equal(fetches(), 1, 'no refresh after stop');
  });

  test('stop is idempotent and start after stop stays stopped', () => {
    const { mgr } = manager();
    mgr.stop();
    mgr.stop();
    mgr.start();
    assert.equal(mgr.isStopped(), true);
  });
});
