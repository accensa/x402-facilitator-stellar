/**
 * Readiness checking (issue #100).
 *
 * GET /healthz answers "is the process up?" and must never consult a
 * dependency — a liveness probe that fails on a downstream outage causes
 * restart loops that make the outage worse. This module is the other half:
 * "can this instance actually settle right now?", reported per network so an
 * orchestrator can stop routing traffic into a broken replica.
 *
 * Per configured network it checks, independently:
 *   - Soroban RPC reachable (JSON-RPC getHealth)
 *   - the facilitator signer account exists and holds at least the funding
 *     floor — an unfunded signer means no settlement can be sponsored
 *
 * BOUNDING THE CHECK. installRpcRetry retries connection failures five times
 * with linear backoff (~12s against a dead endpoint). A readiness probe that
 * inherits that budget hangs the orchestrator's probe window instead of
 * failing fast, so every RPC here runs under its own AbortController timeout
 * (READINESS_TIMEOUT_MS, default 3s) rather than the retry budget. The abort
 * code is not in RETRYABLE, so the wrapper does not retry past it.
 *
 * CACHING. Probes run every 30s per replica; an uncached check would turn each
 * one into a burst of RPC calls across all replicas. Results are cached for
 * READINESS_CACHE_TTL_MS (default 5s).
 *
 * THE RULE FOR `ok` (#897). An instance is ready when it can settle on at
 * least one of its configured networks and its infrastructure (database,
 * Redis, rate-limit backend) is up. A network that is down is reported as
 * `ready: false` under `networks` and named in `degraded_networks`, but it does
 * not take the instance out of service for the others: an instance serving
 * pubnet and testnet must keep taking pubnet traffic through a testnet RPC
 * outage. It is unready only when no network can settle. An alert on a
 * network's own funding or reachability reads `networks.<n>.ready` or
 * `degraded_networks`, not `ok`.
 *
 * CATALOG RULE. Catalogue-store trouble is reported in the response but never
 * fails readiness: processCataloging establishes that a cataloguing failure
 * must never fail a payment, and readiness exists to predict payment
 * capability. Same logic, applied to the same rule.
 */
import { Keypair, xdr } from '@stellar/stellar-sdk';
import { TESTNET } from './config.js';

const DEFAULT_TESTNET_RPC = 'https://soroban-testnet.stellar.org';

/**
 * Builds a readiness checker over the resolved config.
 *
 * @param {object} config - resolved config from resolveConfig()
 * @param {object} [overrides] - test seams
 * @param {Function} [overrides.rpcCall] - async (rpcUrl, body) => parsed JSON;
 *   injected by tests to simulate an unreachable or misbehaving RPC
 * @param {number} [overrides.timeoutMs]
 * @param {number} [overrides.cacheTtlMs]
 * @param {number|string|bigint} [overrides.minBalanceStroops]
 * @param {Function} [overrides.db] - async () => { ok: boolean, error?: string };
 *   database connectivity check
 * @param {Function} [overrides.redis] - async () => { ok: boolean, error?: string };
 *   Redis connectivity check
 * @param {Function} [overrides.rateLimiterBackend] - async () => { ok: boolean, error?: string };
 *   rate limiter backend connectivity check
 */
export function createReadinessChecker(
  config,
  {
    rpcCall,
    timeoutMs = Number(process.env.READINESS_TIMEOUT_MS ?? 3_000),
    cacheTtlMs = Number(process.env.READINESS_CACHE_TTL_MS ?? 5_000),
    minBalanceStroops = process.env.READINESS_FUNDING_FLOOR_STROOPS ?? 0,
    breakerStates = () => null,
    catalog = null,
    db = null,
    redis = null,
    rateLimiterBackend = null,
  } = {},
) {
  const minBalance = BigInt(minBalanceStroops);
  const call = rpcCall ?? ((url, body) => defaultRpcCall(url, body, timeoutMs));
  const targets = config.networks.map(network => {
    const netConfig = config.perNetwork[network];
    const secrets = netConfig.secrets ?? (netConfig.secret ? [netConfig.secret] : []);
    const addresses = secrets.map(sec => Keypair.fromSecret(sec).publicKey());
    const feeBumpAddress = netConfig.feeBumpSecret
      ? Keypair.fromSecret(netConfig.feeBumpSecret).publicKey()
      : null;
    return {
      network,
      rpcUrl: netConfig.rpcUrl ?? (network === TESTNET ? DEFAULT_TESTNET_RPC : undefined),
      addresses,
      feeBumpAddress,
    };
  });

  let cache = null;
  // Bumped by invalidate(), so a probe already in flight cannot re-cache what it dropped.
  let epoch = 0;
  let isShuttingDown = false;

  async function checkRpc(target) {
    if (!target.rpcUrl) {
      return { ok: false, error: `network ${target.network} has no RPC URL configured` };
    }
    const res = await call(target.rpcUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'getHealth',
    });
    const status = res?.result?.status;
    return status === 'healthy'
      ? { ok: true }
      : { ok: false, error: `rpc health '${status}' is not 'healthy'` };
  }

  async function checkSignerAddress(rpcUrl, address) {
    if (!rpcUrl) {
      return { ok: false, address, error: 'network has no RPC URL configured' };
    }
    try {
      const accountId = Keypair.fromPublicKey(address).xdrAccountId();
      const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
      const res = await call(rpcUrl, {
        jsonrpc: '2.0',
        id: 2,
        method: 'getLedgerEntries',
        params: { keys: [key.toXDR('base64')] },
      });
      const entries = res?.result?.entries ?? [];
      if (entries.length === 0) {
        return { ok: false, address, error: `signer account ${address} does not exist (unfunded)` };
      }
      // Soroban RPC's getLedgerEntries returns each entry's ledger data under
      // the `xdr` field (key/xdr/lastModifiedLedgerSeq/extXdr), not `val`.
      const entryData = xdr.LedgerEntryData.fromXDR(entries[0].xdr, 'base64');
      const balanceStroops = BigInt(entryData.account().balance().toString());
      const balance = balanceStroops.toString();
      if (balanceStroops < minBalance) {
        return {
          ok: false,
          address,
          balance_stroops: balance,
          error: `signer ${address} balance ${balance} is below floor ${minBalance}`,
        };
      }
      return { ok: true, address, balance_stroops: balance };
    } catch (err) {
      return { ok: false, address, error: err.message };
    }
  }

  /**
   * Checks every configured signer and the optional fee-bump account.
   *
   * The summary `balance_stroops` is the LOWEST balance among the addresses
   * that reported one, not the first signer's balance: it is the number an
   * operator dashboard or alert rule reads, and the account closest to the
   * funding floor is the one that will stop settlement first. Per-account
   * balances remain in `signers`.
   */
  async function checkSigners(target) {
    if (target.addresses.length === 0) {
      return { ok: false, error: 'no signer accounts configured', signers: [] };
    }
    const addresses = [
      ...target.addresses,
      ...(target.feeBumpAddress ? [target.feeBumpAddress] : []),
    ];
    const results = await Promise.all(
      addresses.map(addr => checkSignerAddress(target.rpcUrl, addr)),
    );

    const allOk = results.every(r => r.ok);
    const lowestBalance = results.reduce((lowest, result) => {
      const balance = result.balance_stroops;
      if (typeof balance !== 'string') return lowest;
      return lowest === undefined || BigInt(balance) < BigInt(lowest) ? balance : lowest;
    }, undefined);
    if (!allOk) {
      const failing = results.filter(r => !r.ok);
      return {
        ok: false,
        balance_stroops: lowestBalance,
        error: failing.map(f => f.error).join('; '),
        signers: results,
      };
    }
    return { ok: true, balance_stroops: lowestBalance, signers: results };
  }

  async function checkNetwork(target) {
    const [rpc, signer] = await Promise.all([
      checkRpc(target).catch(err => ({ ok: false, error: err.message })),
      checkSigners(target).catch(err => ({ ok: false, error: err.message })),
    ]);
    const ready = rpc.ok && signer.ok;
    return {
      network: target.network,
      rpc_url: target.rpcUrl ?? '(package default)',
      ready,
      checks: { rpc_reachable: rpc, signer_funded: signer },
    };
  }

  async function check() {
    if (isShuttingDown) {
      return {
        ok: false,
        status: 'shutting_down',
        checked_at: new Date().toISOString(),
        reason: 'shutdown_in_progress',
      };
    }
    const fresh = cache && Date.now() - cache.checked_at_ms < cacheTtlMs;
    if (fresh) return cache.snapshot;
    const startedIn = epoch;

    const checkedNetworks = await Promise.all(targets.map(checkNetwork));
    const networks = Object.fromEntries(checkedNetworks.map(network => [network.network, network]));
    const networkList = Object.values(networks);
    // At least one network can settle. A deployment with no networks at all has
    // nothing to be unready for, so it keeps the old vacuous truth.
    const networkReady = networkList.length === 0 || networkList.some(n => n.ready);
    const degradedNetworks = networkList.filter(n => !n.ready).map(n => n.network);

    // Reported, never fatal: see CATALOG RULE above.
    let catalogState = null;
    if (catalog) {
      catalogState = { backend: catalog.constructor.name, ok: true };
      try {
        if (typeof catalog.healthCheck === 'function') {
          const health = await catalog.healthCheck();
          catalogState.ok = health?.ok !== false;
        }
      } catch (err) {
        catalogState.ok = false;
        catalogState.error = err.message;
      }
    }

    // Database connectivity check
    let dbState = { ok: true, component: 'database' };
    if (db) {
      try {
        const result = await db();
        dbState = { ok: result?.ok ?? true, component: 'database', ...result };
      } catch (err) {
        dbState = { ok: false, component: 'database', error: err.message };
      }
    }

    // Redis connectivity check
    let redisState = { ok: true, component: 'redis' };
    if (redis) {
      try {
        const result = await redis();
        redisState = { ok: result?.ok ?? true, component: 'redis', ...result };
      } catch (err) {
        redisState = { ok: false, component: 'redis', error: err.message };
      }
    }

    // Rate limiter backend check
    let rateLimiterState = { ok: true, component: 'rate_limiter_backend' };
    if (rateLimiterBackend) {
      try {
        const result = await rateLimiterBackend();
        rateLimiterState = { ok: result?.ok ?? true, component: 'rate_limiter_backend', ...result };
      } catch (err) {
        rateLimiterState = { ok: false, component: 'rate_limiter_backend', error: err.message };
      }
    }

    const infrastructureReady = dbState.ok && redisState.ok && rateLimiterState.ok;
    const ready = networkReady && infrastructureReady;

    const snapshot = {
      ok: ready,
      status: ready ? 'ready' : 'not_ready',
      checked_at: new Date().toISOString(),
      networks,
      degraded_networks: degradedNetworks,
      breakers: breakerStates(),
      ...(catalogState ? { catalog: catalogState } : {}),
      database: dbState,
      redis: redisState,
      rate_limiter_backend: rateLimiterState,
    };
    if (startedIn === epoch) cache = { checked_at_ms: Date.now(), snapshot };
    return snapshot;
  }

  /** Test/ops seam: drop the cache so the next check dials for real. */
  function invalidate() {
    epoch += 1;
    cache = null;
  }

  function setShuttingDown() {
    isShuttingDown = true;
    cache = null;
  }

  return { check, invalidate, setShuttingDown };
}

/**
 * One JSON-RPC POST under its own hard timeout. Uses globalThis.fetch (the
 * retry-wrapped one), but the abort fires inside the retry window's first
 * attempt and ABORT_ERR is not retryable, so the budget cannot stretch this.
 */
async function defaultRpcCall(rpcUrl, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`rpc http ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}
