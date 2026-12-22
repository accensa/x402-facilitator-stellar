/**
 * GET /readyz and the readiness checker (issue #100).
 *
 * The distinction under test: /healthz is liveness — cheap, dependency-free,
 * always 200 while the process runs. /readyz is readiness — it CAN fail,
 * names which check failed for which network, is cached, bounds its own RPC
 * timeouts instead of inheriting the ~12s retry budget, and reports catalogue
 * trouble without ever failing on it.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, xdr } from '@stellar/stellar-sdk';
import { performance } from 'node:perf_hooks';
import { createReadinessChecker } from '../src/readiness.js';
import { serve } from './helpers/app.js';

// A fresh random signer per run — nothing asserts a specific address.
function signerSecret() {
  return Keypair.random().secret();
}

const SECRET_A = signerSecret();

function configWith(networks) {
  const perNetwork = {};
  for (const [network, rpcUrl] of networks) {
    perNetwork[network] = { secret: SECRET_A, rpcUrl };
  }
  return {
    networks: networks.map(([n]) => n),
    perNetwork,
    apiKeys: [],
  };
}

/** Builds an rpcCall stub whose getHealth/getLedgerEntries behaviour is scripted. */
function rpcStub({
  healthy = true,
  balance = 100_000_000,
  accountMissing = false,
  failDial = false,
} = {}) {
  const calls = [];
  const address = Keypair.fromSecret(SECRET_A).publicKey();
  const accountId = Keypair.fromPublicKey(address).xdrAccountId();
  let entryVal = null;
  if (!accountMissing) {
    const acct = new xdr.AccountEntry({
      accountId,
      balance: new xdr.Int64(balance),
      seqNum: new xdr.SequenceNumber(new xdr.Int64(0)),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: '',
      thresholds: Buffer.alloc(4, 1),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    });
    entryVal = xdr.LedgerEntryData.account(acct).toXDR('base64');
  }
  const stub = async (url, body) => {
    calls.push(body.method);
    if (failDial) {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    }
    if (body.method === 'getHealth') {
      return { result: { status: healthy ? 'healthy' : 'degraded' } };
    }
    if (body.method === 'getLedgerEntries') {
      // Soroban RPC returns the entry's ledger data under `xdr` (shape:
      // key/xdr/lastModifiedLedgerSeq/extXdr). The stub must mirror the real
      // wire shape or the checker can pass tests while failing in production.
      return { result: { entries: entryVal ? [{ xdr: entryVal }] : [] } };
    }
    throw new Error(`unexpected method ${body.method}`);
  };
  stub.calls = calls;
  return stub;
}

/** Builds an rpcCall stub that reports a distinct balance per signer address. */
function multiSignerRpcStub(balances) {
  const entries = new Map();
  for (const [address, balance] of Object.entries(balances)) {
    const accountId = Keypair.fromPublicKey(address).xdrAccountId();
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const acct = new xdr.AccountEntry({
      accountId,
      balance: new xdr.Int64(balance),
      seqNum: new xdr.SequenceNumber(new xdr.Int64(0)),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: '',
      thresholds: Buffer.alloc(4, 1),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    });
    entries.set(key.toXDR('base64'), xdr.LedgerEntryData.account(acct).toXDR('base64'));
  }

  return async (_url, body) => {
    if (body.method === 'getHealth') return { result: { status: 'healthy' } };
    if (body.method === 'getLedgerEntries') {
      const entry = entries.get(body.params.keys[0]);
      return { result: { entries: entry ? [{ xdr: entry }] : [] } };
    }
    throw new Error(`unexpected method ${body.method}`);
  };
}

describe('readiness checker', () => {
  test('healthy rpc and a funded signer are ready', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, { rpcCall: rpcStub(), cacheTtlMs: 0 });
    const report = await checker.check();
    assert.equal(report.ok, true);
    assert.equal(report.status, 'ready');
    assert.equal(report.networks['stellar:testnet'].ready, true);
    assert.equal(report.networks['stellar:testnet'].checks.rpc_reachable.ok, true);
    assert.equal(report.networks['stellar:testnet'].checks.signer_funded.ok, true);
  });

  test('unreachable rpc fails with the check named for the network', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub({ failDial: true }),
      cacheTtlMs: 0,
    });
    const report = await checker.check();
    assert.equal(report.ok, false);
    const net = report.networks['stellar:testnet'];
    assert.equal(net.ready, false);
    assert.equal(net.checks.rpc_reachable.ok, false);
    assert.match(net.checks.rpc_reachable.error, /ECONNREFUSED/);
    // The failing check and the network are both named — an operator reads the
    // body without correlating logs.
    assert.equal(net.checks.signer_funded.ok, false, 'signer check cannot succeed either');
  });

  test('a network with no RPC URL fails as a configuration error without dialing', async () => {
    const config = {
      networks: ['stellar:pubnet'],
      perNetwork: { 'stellar:pubnet': { secret: SECRET_A } },
      apiKeys: [],
    };
    const calls = [];
    const checker = createReadinessChecker(config, {
      rpcCall: async (url, body) => {
        calls.push({ url, body });
        throw new Error('the missing-URL path must not dial');
      },
      cacheTtlMs: 0,
    });

    const report = await checker.check();
    assert.equal(report.ok, false);
    const net = report.networks['stellar:pubnet'];
    assert.equal(net.ready, false);
    assert.equal(net.checks.rpc_reachable.ok, false);
    assert.equal(
      net.checks.rpc_reachable.error,
      'network stellar:pubnet has no RPC URL configured',
    );
    assert.equal(net.checks.signer_funded.ok, false);
    assert.deepEqual(calls, [], 'no RPC call may be made for a target without a URL');
  });

  test('a testnet target with no RPC URL keeps the package default', async () => {
    const config = {
      networks: ['stellar:testnet'],
      perNetwork: { 'stellar:testnet': { secret: SECRET_A } },
      apiKeys: [],
    };
    const urls = [];
    const stub = rpcStub();
    const checker = createReadinessChecker(config, {
      rpcCall: (url, body) => {
        urls.push(url);
        return stub(url, body);
      },
      cacheTtlMs: 0,
    });

    const report = await checker.check();
    assert.equal(report.ok, true);
    assert.equal(report.networks['stellar:testnet'].rpc_url, 'https://soroban-testnet.stellar.org');
    assert.ok(urls.length >= 2);
    assert.ok(urls.every(url => url === 'https://soroban-testnet.stellar.org'));
  });

  test('the signer summary balance is the lowest across checked addresses (#879)', async () => {
    const primary = Keypair.random();
    const secondary = Keypair.random();
    const config = {
      networks: ['stellar:testnet'],
      perNetwork: {
        'stellar:testnet': {
          rpcUrl: 'http://rpc.test',
          secrets: [primary.secret(), secondary.secret()],
        },
      },
      apiKeys: [],
    };
    const checker = createReadinessChecker(config, {
      rpcCall: multiSignerRpcStub({
        [primary.publicKey()]: 10_000_000_000,
        [secondary.publicKey()]: 2_000_000,
      }),
      cacheTtlMs: 0,
    });

    const report = await checker.check();
    const signer = report.networks['stellar:testnet'].checks.signer_funded;
    assert.equal(signer.ok, true);
    assert.equal(signer.balance_stroops, '2000000');
    assert.deepEqual(
      signer.signers.map(result => result.balance_stroops),
      ['10000000000', '2000000'],
      'the per-signer detail still lists every checked address',
    );
  });

  test('the failing signer summary still reports the lowest balance', async () => {
    const primary = Keypair.random();
    const underfunded = Keypair.random();
    const config = {
      networks: ['stellar:testnet'],
      perNetwork: {
        'stellar:testnet': {
          rpcUrl: 'http://rpc.test',
          secrets: [primary.secret(), underfunded.secret()],
        },
      },
      apiKeys: [],
    };
    const checker = createReadinessChecker(config, {
      rpcCall: multiSignerRpcStub({
        [primary.publicKey()]: 10_000_000_000,
        [underfunded.publicKey()]: 500,
      }),
      cacheTtlMs: 0,
      minBalanceStroops: 1_000_000,
    });

    const report = await checker.check();
    const signer = report.networks['stellar:testnet'].checks.signer_funded;
    assert.equal(signer.ok, false);
    assert.equal(signer.balance_stroops, '500');
    assert.match(signer.error, /below floor 1000000/);
  });

  test('a missing or below-floor signer account fails readiness by name', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);

    const missing = createReadinessChecker(config, {
      rpcCall: rpcStub({ accountMissing: true }),
      cacheTtlMs: 0,
    });
    const missingReport = await missing.check();
    assert.equal(missingReport.networks['stellar:testnet'].checks.rpc_reachable.ok, true);
    assert.equal(missingReport.networks['stellar:testnet'].checks.signer_funded.ok, false);
    assert.match(
      missingReport.networks['stellar:testnet'].checks.signer_funded.error,
      /does not exist/,
    );

    const poor = createReadinessChecker(config, {
      rpcCall: rpcStub({ balance: 500 }),
      cacheTtlMs: 0,
      minBalanceStroops: 1_000_000,
    });
    const poorReport = await poor.check();
    const signer = poorReport.networks['stellar:testnet'].checks.signer_funded;
    assert.equal(signer.ok, false);
    // Multi-signer: individual signer results are in signer.signers[]
    assert.equal(signer.signers[0].balance_stroops, '500');
    assert.match(signer.error, /below floor 1000000/);
  });

  test('large signer balances compare and report exact stroops', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const exactBalance = 9_007_199_254_740_993n;
    const exact = await createReadinessChecker(config, {
      rpcCall: rpcStub({ balance: exactBalance }),
      cacheTtlMs: 0,
      minBalanceStroops: exactBalance,
    }).check();
    const exactSigner = exact.networks['stellar:testnet'].checks.signer_funded;
    assert.equal(exactSigner.ok, true);
    assert.equal(exactSigner.balance_stroops, exactBalance.toString());

    const belowFloor = await createReadinessChecker(config, {
      rpcCall: rpcStub({ balance: exactBalance }),
      cacheTtlMs: 0,
      minBalanceStroops: exactBalance + 1n,
    }).check();
    const underfunded = belowFloor.networks['stellar:testnet'].checks.signer_funded;
    assert.equal(underfunded.ok, false);
    assert.equal(underfunded.signers[0].balance_stroops, exactBalance.toString());
    assert.match(underfunded.error, /balance 9007199254740993 is below floor 9007199254740994/);
  });

  // The rule for `ok` (#897): ready when at least one configured network can
  // settle and the infrastructure is up. A down network is reported per network
  // and in `degraded_networks`, but does not take the instance out of service.
  const mixed = async (networks, { cacheTtlMs = 0, ...extra } = {}) => {
    const good = rpcStub();
    const down = rpcStub({ failDial: true });
    const config = configWith(networks.map(([n, state]) => [n, `http://${state}.rpc`]));
    const checker = createReadinessChecker(config, {
      rpcCall: (url, body) => (url.includes('good') ? good(url, body) : down(url, body)),
      cacheTtlMs,
      ...extra,
    });
    return checker.check();
  };

  test('per-network status: one ready and one unready network keep the instance ready', async () => {
    const report = await mixed([
      ['stellar:testnet', 'good'],
      ['stellar:pubnet', 'bad'],
    ]);
    assert.equal(report.ok, true, 'a down network must not take the instance out of service');
    assert.equal(report.status, 'ready');
    assert.equal(report.networks['stellar:testnet'].ready, true);
    assert.equal(report.networks['stellar:pubnet'].ready, false);
    assert.deepEqual(report.degraded_networks, ['stellar:pubnet']);
  });

  test('a testnet outage does not mark an instance serving pubnet unready (#897)', async () => {
    const report = await mixed([
      ['stellar:testnet', 'bad'],
      ['stellar:pubnet', 'good'],
    ]);
    assert.equal(report.ok, true);
    assert.equal(report.status, 'ready');
    assert.equal(report.networks['stellar:pubnet'].ready, true);
    assert.equal(report.networks['stellar:testnet'].ready, false);
    assert.deepEqual(report.degraded_networks, ['stellar:testnet']);
  });

  test('the per-network detail of a down network stays in the response', async () => {
    const report = await mixed([
      ['stellar:testnet', 'bad'],
      ['stellar:pubnet', 'good'],
    ]);
    const down = report.networks['stellar:testnet'];
    assert.equal(down.checks.rpc_reachable.ok, false);
    assert.match(down.checks.rpc_reachable.error, /ECONNREFUSED/);
    assert.equal(down.checks.signer_funded.ok, false);
    assert.equal(down.rpc_url, 'http://bad.rpc');
  });

  test('every network down is not ready, and each is named as degraded', async () => {
    const report = await mixed([
      ['stellar:testnet', 'bad'],
      ['stellar:pubnet', 'bad'],
    ]);
    assert.equal(report.ok, false);
    assert.equal(report.status, 'not_ready');
    assert.deepEqual(report.degraded_networks, ['stellar:testnet', 'stellar:pubnet']);
  });

  test('every network ready reports no degraded networks', async () => {
    const report = await mixed([
      ['stellar:testnet', 'good'],
      ['stellar:pubnet', 'good'],
    ]);
    assert.equal(report.ok, true);
    assert.deepEqual(report.degraded_networks, []);
  });

  test('slow network checks run concurrently', async () => {
    const config = configWith([
      ['stellar:testnet', 'http://testnet.rpc'],
      ['stellar:pubnet', 'http://pubnet.rpc'],
    ]);
    const stub = rpcStub();
    const checker = createReadinessChecker(config, {
      rpcCall: async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 100));
        return stub(...args);
      },
      cacheTtlMs: 0,
    });

    const startedAt = performance.now();
    const report = await checker.check();
    const elapsedMs = performance.now() - startedAt;

    assert.equal(report.ok, true);
    assert.ok(elapsedMs < 350, `two networks took ${elapsedMs.toFixed(0)}ms`);
  });

  test('an unfunded signer on one network degrades it without failing the instance', async () => {
    const funded = rpcStub();
    const unfunded = rpcStub({ accountMissing: true });
    const config = configWith([
      ['stellar:testnet', 'http://funded.rpc'],
      ['stellar:pubnet', 'http://unfunded.rpc'],
    ]);
    const report = await createReadinessChecker(config, {
      rpcCall: (url, body) => (url.includes('unfunded') ? unfunded(url, body) : funded(url, body)),
      cacheTtlMs: 0,
    }).check();
    assert.equal(report.ok, true);
    assert.equal(report.networks['stellar:pubnet'].checks.signer_funded.ok, false);
    assert.deepEqual(report.degraded_networks, ['stellar:pubnet']);
  });

  test('infrastructure down still fails readiness even when a network is ready', async () => {
    const report = await mixed(
      [
        ['stellar:testnet', 'good'],
        ['stellar:pubnet', 'bad'],
      ],
      { db: async () => ({ ok: false, error: 'db down' }) },
    );
    assert.equal(report.ok, false);
    assert.equal(report.status, 'not_ready');
    assert.equal(report.networks['stellar:testnet'].ready, true);
  });

  test('results are cached for the ttl; invalidation forces a re-dial', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const stub = rpcStub();
    const checker = createReadinessChecker(config, { rpcCall: stub, cacheTtlMs: 60_000 });

    await checker.check();
    await checker.check();
    assert.deepEqual(stub.calls.length, 2, 'second call inside ttl served from cache');

    checker.invalidate();
    await checker.check();
    assert.ok(stub.calls.length > 2, 'invalidated check dials again');
  });

  test('a probe that was in flight during invalidate() is not cached', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    let release;
    const gate = new Promise(resolve => (release = resolve));
    let dbCalls = 0;
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 60_000,
      db: async () => {
        if (++dbCalls === 1) await gate;
        return { ok: true };
      },
    });

    const stale = checker.check();
    checker.invalidate();
    release();
    await stale;
    await checker.check();
    assert.equal(dbCalls, 2, 'the check after invalidate() probes again');
  });

  test('catalogue trouble is reported but never fails readiness', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const catalog = {
      healthCheck: async () => {
        throw new Error('index corrupted');
      },
    };
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 0,
      catalog,
    });
    const report = await checker.check();
    assert.equal(report.ok, true, 'catalogue failure must not fail readiness');
    assert.equal(report.catalog.ok, false);
    assert.match(report.catalog.error, /corrupted/);
  });

  test('setShuttingDown flips check to ok: false and status: shutting_down', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 0,
    });
    let report = await checker.check();
    assert.equal(report.ok, true);
    checker.setShuttingDown();
    report = await checker.check();
    assert.equal(report.ok, false);
    assert.equal(report.status, 'shutting_down');
  });

  test('database check failure fails readiness and names the component', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 0,
      db: async () => ({ ok: false, error: 'connection refused' }),
    });
    const report = await checker.check();
    assert.equal(report.ok, false);
    assert.equal(report.database.ok, false);
    assert.equal(report.database.component, 'database');
    assert.match(report.database.error, /connection refused/);
  });

  test('redis check failure fails readiness and names the component', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 0,
      redis: async () => ({ ok: false, error: 'ECONNREFUSED' }),
    });
    const report = await checker.check();
    assert.equal(report.ok, false);
    assert.equal(report.redis.ok, false);
    assert.equal(report.redis.component, 'redis');
    assert.match(report.redis.error, /ECONNREFUSED/);
  });

  test('rate limiter backend check failure fails readiness and names the component', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 0,
      rateLimiterBackend: async () => ({ ok: false, error: 'table missing' }),
    });
    const report = await checker.check();
    assert.equal(report.ok, false);
    assert.equal(report.rate_limiter_backend.ok, false);
    assert.equal(report.rate_limiter_backend.component, 'rate_limiter_backend');
    assert.match(report.rate_limiter_backend.error, /table missing/);
  });

  test('all infrastructure checks pass when healthy', async () => {
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 0,
      db: async () => ({ ok: true }),
      redis: async () => ({ ok: true }),
      rateLimiterBackend: async () => ({ ok: true }),
    });
    const report = await checker.check();
    assert.equal(report.ok, true);
    assert.equal(report.database.ok, true);
    assert.equal(report.redis.ok, true);
    assert.equal(report.rate_limiter_backend.ok, true);
  });

  test('infrastructure checks are cached with the same TTL', async () => {
    let dbCalls = 0;
    const config = configWith([['stellar:testnet', 'http://rpc.test']]);
    const checker = createReadinessChecker(config, {
      rpcCall: rpcStub(),
      cacheTtlMs: 60_000,
      db: async () => {
        dbCalls++;
        return { ok: true };
      },
    });
    await checker.check();
    await checker.check();
    assert.equal(dbCalls, 1, 'db check should be cached');
    checker.invalidate();
    await checker.check();
    assert.equal(dbCalls, 2, 'db check should run again after invalidation');
  });
});

describe('GET /readyz over HTTP', () => {
  test('503 with a body naming the failing dependency and network', async () => {
    const app = await serve({
      extras: {
        readiness: {
          check: async () => ({
            ok: false,
            status: 'not_ready',
            checked_at: new Date().toISOString(),
            networks: {
              'stellar:testnet': {
                ready: false,
                checks: { rpc_reachable: { ok: false, error: 'connect ECONNREFUSED' } },
              },
            },
            breakers: {},
          }),
        },
      },
    });
    try {
      const res = await app.get('/readyz');
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.match(
        JSON.stringify(body.networks['stellar:testnet'].checks.rpc_reachable.error),
        /ECONNREFUSED/,
      );
    } finally {
      await app.close();
    }
  });

  test('200 when every network is ready', async () => {
    const app = await serve({
      extras: {
        readiness: {
          check: async () => ({ ok: true, status: 'ready', networks: {}, breakers: {} }),
        },
      },
    });
    try {
      const res = await app.get('/readyz');
      assert.equal(res.status, 200);
      assert.equal((await res.json()).status, 'ready');
    } finally {
      await app.close();
    }
  });
});
