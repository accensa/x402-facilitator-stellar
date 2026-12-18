/**
 * Configuration, resolved once at boot so a misconfiguration fails at start
 * rather than on the first payment.
 */

import crypto from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';

/** CAIP-2 identifiers. Both are committed deliverables in the RFP, not one or the other. */
export const TESTNET = 'stellar:testnet';
export const PUBNET = 'stellar:pubnet';

/**
 * Default per-transaction fee ceiling in stroops, shared by resolveConfig
 * (facilitator.js) and RateLimiter so worst-case fee reservations derive from
 * the same single source of truth (#869).
 */
export const DEFAULT_MAX_TX_FEE_STROOPS = 50_000;

/**
 * Minimum length of an API key secret, enforced at boot (#207).
 *
 * Exported so the constraint is testable and documented rather than being a
 * magic number inside the parser. See the check below for why a length floor
 * is load-bearing here.
 */
export const MIN_API_KEY_LENGTH = 32;

/** True when a postgres:// URL carries userinfo — forbidden in Vault mode (#127). */
function vaultUrlHasUserinfo(url) {
  try {
    const parsed = new URL(url);
    return Boolean(parsed.username) || Boolean(parsed.password);
  } catch {
    return false;
  }
}

/**
 * Networks this instance serves.
 *
 * Defaults to testnet only. Pubnet requires an explicit opt-in *and* its own
 * signer secret, because the failure mode of accidentally running a mainnet
 * facilitator with a testnet-shaped config is losing real money.
 */
/**
 * Parses one integer-valued env var, with a default and bounds.
 *
 * Every numeric setting follows the same policy (#674), and it is the same one
 * the secrets above use: a typo is a boot error, an absent variable takes the
 * default. Before this, `RATE_LIMIT_VERIFY_RPM=60O` stopped the process while
 * `DISCOVERY_CACHE_MAX_AGE_SECONDS=60O` silently served a 60-second cache —
 * two opposite answers to the same mistake. A value must now be plain decimal
 * digits, so `Number()`'s coercions no longer let `60O`, `1e2`, `12.5`, `-1`
 * or a lone space through. The message names the variable, the raw value and
 * the accepted range, because a boot error is only actionable if it says which
 * setting is wrong and what was read. (#175, #200, #674)
 *
 * `emptyIsDefault` preserves the `''`-means-unset convention an `.env` file
 * produces for a variable declared but left blank: that value takes the
 * default. Whitespace is *not* an unset value — it is a typo — and is refused,
 * so `" 60 "` and `"60 s"` both stop the boot rather than being trimmed into
 * something that looks intentional.
 */
function parseBoundedInt(
  value,
  { name, defaultValue, min = 0, max = Number.MAX_SAFE_INTEGER, emptyIsDefault = false },
) {
  const raw = value ?? String(defaultValue);
  if (emptyIsDefault && raw === '') return defaultValue;
  const n = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a finite integer between ${min} and ${max}, got "${raw}".`);
  }
  return n;
}

/**
 * Positive integer from an env var: 1 or more, bounded by `max` (#175).
 * Shares {@link parseBoundedInt}'s policy: a typo is a boot error, an absent
 * variable takes the default.
 */
function parsePositiveInt(value, options) {
  return parseBoundedInt(value, { min: 1, ...options });
}

function parseSecrets(env, pluralKey, singularKey) {
  const raw = env[pluralKey] ?? env[singularKey];
  if (!raw) {
    throw new Error(
      `${singularKey} is unset (${pluralKey} or ${singularKey} is required). ` +
        'Generate one with: stellar keys generate facilitator --network testnet --fund',
    );
  }
  const secrets = raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  if (secrets.length === 0) {
    throw new Error(`${pluralKey} or ${singularKey} cannot be empty.`);
  }

  const seen = new Set();
  for (const s of secrets) {
    // A checksum-aware StrKey decode, not a first-character test (#498): a
    // truncated, wrongly-prefixed or bad-checksum string starts with "S" and
    // used to pass here, only to fail later inside createEd25519Signer. The
    // decode is deliberately stateless — the secret is never echoed back.
    if (!StrKey.isValidEd25519SecretSeed(s)) {
      throw new Error(`Facilitator secret key must be a Stellar secret key (starts with S).`);
    }
    if (seen.has(s)) {
      throw new Error(`Duplicate secret key found in ${pluralKey} or ${singularKey}.`);
    }
    seen.add(s);
  }
  return secrets;
}

function parseOptionalSecret(env, key) {
  const raw = env[key]?.trim();
  if (!raw) return null;
  // Same checksum-aware decode as parseSecrets (#498).
  if (!StrKey.isValidEd25519SecretSeed(raw)) {
    throw new Error(`${key} must be a valid Stellar secret key (starts with S).`);
  }
  return raw;
}

/**
 * Hosts a remote key source may live on, from KEY_MANAGER_ALLOWED_HOSTS (#675).
 *
 * Comma-separated hostnames, compared case-insensitively on a dot boundary:
 * `example.com` covers `example.com` and `vault.example.com`, never
 * `evil-example.com`. Unset means any host is accepted, which is the pre-#675
 * behaviour; the https rule below still applies.
 */
function parseKeyManagerAllowedHosts(value) {
  return (value ?? '')
    .split(',')
    .map(host => host.trim().toLowerCase())
    .filter(Boolean);
}

function keyManagerHostAllowed(hostname, allowedHosts) {
  if (allowedHosts.length === 0) return true;
  const host = hostname.toLowerCase();
  return allowedHosts.some(entry => host === entry || host.endsWith(`.${entry}`));
}

/**
 * Validate a remote key-source URL at boot (#675).
 *
 * The value at KEY_MANAGER_URL decides which keys sign settlements, so a
 * mistyped or plaintext URL is a money question, not a convenience one. It is
 * checked here rather than at the first fetch so a bad configuration costs a
 * restart instead of a silently different signer set.
 *
 * Rules: absolute http(s) only, no embedded userinfo (it would be sent on
 * every poll and land in logs), https unless the instance is a development or
 * test one, and an optional host allowlist. The error names the variable and
 * the host, never the full URL — that is the string that can carry a
 * credential.
 *
 * Returns null for an unset or blank value, matching the "no key manager"
 * configuration.
 */
function parseKeyManagerUrl(value, name, { nodeEnv, allowedHosts }) {
  const raw = value?.trim();
  if (!raw) return null;

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      `${name} must be an absolute URL, e.g. https://vault.example.com/v1/x402/signers.`,
    );
  }

  if (url.username || url.password) {
    throw new Error(
      `${name} must not embed credentials (userinfo); host "${url.host}" was given with one.`,
    );
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `${name} must use http or https, got "${url.protocol.replace(':', '')}" for host "${url.host}".`,
    );
  }

  if (url.protocol === 'http:' && nodeEnv !== 'test' && nodeEnv !== 'development') {
    throw new Error(
      `${name} must use https when NODE_ENV=${nodeEnv}; got "${url.protocol}//${url.host}". ` +
        'Use http only for a development or test instance.',
    );
  }

  if (!keyManagerHostAllowed(url.hostname, allowedHosts)) {
    throw new Error(
      `${name} host "${url.hostname}" is not listed in KEY_MANAGER_ALLOWED_HOSTS. ` +
        'Add the host there, or remove it from the URL.',
    );
  }

  return raw;
}

/**
 * Non-negative integer from an env var: 0 is allowed and meaningful for the
 * discovery cache, where `max-age=0` disables client-side caching (#200).
 *
 * Same policy as {@link parsePositiveInt} (#674): absent or blank takes the
 * default, garbage is a boot error. This used to swallow a typo and fall back
 * to the default so it could not poison a Cache-Control header, but that made
 * `DISCOVERY_CACHE_MAX_AGE_SECONDS=60O` look like an intentional 60 seconds —
 * a wrong header is cheaper to catch at boot than after a week of stale pages.
 */
function nonNegativeInt(value, { name, defaultValue, max = Number.MAX_SAFE_INTEGER }) {
  return parseBoundedInt(value, { name, defaultValue, min: 0, max, emptyIsDefault: true });
}

/**
 * Optional Pactwright `pact` contract for the `pact` scheme (docs/scheme_pact_stellar.md).
 * Unset means the scheme is not offered on that network.
 */
function parsePactContract(value, key) {
  const raw = value?.trim();
  if (!raw) return null;
  if (!StrKey.isValidContract(raw)) {
    throw new Error(`${key} must be a Soroban contract id (starts with C).`);
  }
  return raw;
}

/** `pact.open` pays storage rent, so it needs a higher fee ceiling than a transfer. */
function parsePactFeeCeiling(value, key) {
  return parsePositiveInt(value, {
    name: key,
    defaultValue: 250_000,
    min: 100,
    max: 10_000_000,
  });
}

export function resolveConfig(env = process.env) {
  const testnetSecrets = parseSecrets(env, 'FACILITATOR_SECRETS', 'FACILITATOR_SECRET');
  const testnetFeeBumpSecret = parseOptionalSecret(env, 'FEE_BUMP_SECRET');

  // Read once, before the per-network blocks, so the key-source validator can
  // apply the same https rule and allowlist to both networks (#675).
  const nodeEnv = env.NODE_ENV ?? 'development';
  const keyManagerAllowedHosts = parseKeyManagerAllowedHosts(env.KEY_MANAGER_ALLOWED_HOSTS);

  const networks = [TESTNET];
  const perNetwork = {
    [TESTNET]: {
      secrets: testnetSecrets,
      secret: testnetSecrets[0],
      feeBumpSecret: testnetFeeBumpSecret,
      rpcUrl: env.STELLAR_RPC_URL,
      horizonUrl: env.HORIZON_URL || 'https://horizon-testnet.stellar.org',
      maxTransactionFeeStroops: parsePositiveInt(env.MAX_TX_FEE_STROOPS, {
        name: 'MAX_TX_FEE_STROOPS',
        defaultValue: DEFAULT_MAX_TX_FEE_STROOPS,
        min: 100,
        max: 10_000_000,
      }),
      keyManagerUrl: parseKeyManagerUrl(env.KEY_MANAGER_URL, 'KEY_MANAGER_URL', {
        nodeEnv,
        allowedHosts: keyManagerAllowedHosts,
      }),
      keyManagerPollIntervalMs: nonNegativeInt(env.KEY_MANAGER_POLL_INTERVAL_MS, {
        name: 'KEY_MANAGER_POLL_INTERVAL_MS',
        defaultValue: 0,
      }),
      pactContractId: parsePactContract(env.PACT_CONTRACT_ID, 'PACT_CONTRACT_ID'),
      pactMaxTransactionFeeStroops: parsePactFeeCeiling(
        env.PACT_MAX_TX_FEE_STROOPS,
        'PACT_MAX_TX_FEE_STROOPS',
      ),
    },
  };

  const rawApiKeys = (env.FACILITATOR_API_KEYS ?? '')
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);

  // Keys revoked without being removed from the list, so the revocation itself
  // is a reviewable, auditable act and the secret stays out of git history as a
  // "deleted" line (#207). Compared upper-cased, matching req.keyId.
  const revokedApiKeyIds = new Set(
    (env.FACILITATOR_REVOKED_API_KEYS ?? '')
      .split(',')
      .map(k => k.trim().toUpperCase())
      .filter(Boolean),
  );

  const apiKeys = rawApiKeys.map((keyStr, index) => {
    let id = `key_${index}`;
    let secretPart = keyStr;
    const colonIdx = keyStr.indexOf(':');
    if (colonIdx > 0) {
      id = keyStr.substring(0, colonIdx);
      secretPart = keyStr.substring(colonIdx + 1);
    }
    // Validate that key id can be used in env var names (alphanumeric and underscore only)
    if (!/^[A-Za-z0-9_]+$/.test(id)) {
      throw new Error(
        `API key id "${id}" contains invalid characters. Key ids must be alphanumeric and underscore only to work with RATE_LIMIT_ overrides.`,
      );
    }

    // Optional third field: expiry, as epoch seconds (#207). Epoch rather than
    // ISO-8601 because the separator here is `:` and `2026-01-01T00:00:00Z`
    // contains two more of them. Validated now, enforced per request.
    let expiresAt = null;
    const expiryIdx = secretPart.lastIndexOf(':');
    if (expiryIdx > 0) {
      const rawExpiry = secretPart.substring(expiryIdx + 1);
      if (!/^\d+$/.test(rawExpiry)) {
        throw new Error(
          `API key "${id}" has an unparseable expiry "${rawExpiry}". Use epoch seconds, e.g. "${id}:<secret>:${Math.floor(Date.now() / 1000) + 86400}".`,
        );
      }
      expiresAt = Number(rawExpiry) * 1000;
      secretPart = secretPart.substring(0, expiryIdx);
    }

    // A key is the only thing between an unauthenticated caller and a signed
    // settlement, and nothing was stopping one from being "a" (#207): the
    // secret is hashed with a single unsalted SHA-256, which is not a
    // work factor, so the whole of its strength has to come from the secret
    // itself. `openssl rand -base64 32` yields 44 characters carrying 256 bits
    // of entropy; 8 characters of a human-chosen word carries a few dozen. The
    // floor is not a proof of strength — it is the point below which the
    // question is not worth arguing.
    if (secretPart.length < MIN_API_KEY_LENGTH) {
      throw new Error(
        `API key "${id}" has a ${secretPart.length}-character secret; at least ${MIN_API_KEY_LENGTH} are required. ` +
          `Generate one with: openssl rand -base64 32`,
      );
    }

    return {
      id,
      hash: crypto.createHash('sha256').update(secretPart).digest(),
      expiresAt,
      // The id is recorded here too so verification can report *why* a key that
      // matched was refused, without consulting config again.
      revoked: revokedApiKeyIds.has(id.toUpperCase()),
    };
  });

  for (const revokedId of revokedApiKeyIds) {
    if (!apiKeys.some(k => k.id.toUpperCase() === revokedId)) {
      // Not an error: removing the key from FACILITATOR_API_KEYS is the end
      // state, and the revocation entry is what makes that safe to do. Warn,
      // because a typo'd id otherwise revokes nothing at all.
      console.warn(
        `FACILITATOR_REVOKED_API_KEYS lists "${revokedId}", which matches no key in FACILITATOR_API_KEYS.`,
      );
    }
  }

  // Parse Rate Limits
  const parseLimits = str => {
    const limits = {
      verifyRpm: 60,
      settleRpm: 10,
      settleRph: 100,
      settleRpd: 1000,
      feeSpd: 5000000,
      catalogRpm: 10,
    };
    if (!str) return limits;
    str.split(',').forEach(pair => {
      const parts = pair.split('=');
      if (parts.length !== 2) return; // Skip malformed pairs
      const [k, v] = parts;
      // Skip if value is empty or not a valid number
      if (v === '' || Number.isNaN(Number(v))) return;
      const numValue = Number(v);
      if (k === 'verify_rpm') limits.verifyRpm = numValue;
      if (k === 'settle_rpm') limits.settleRpm = numValue;
      if (k === 'settle_rph') limits.settleRph = numValue;
      if (k === 'settle_rpd') limits.settleRpd = numValue;
      if (k === 'fee_spd') limits.feeSpd = numValue;
      if (k === 'catalog_rpm') limits.catalogRpm = numValue;
    });
    return limits;
  };

  /**
   * Trusted CIDR blocks that bypass rate limiting (#410). Entries are validated
   * by RateLimiter at boot; a forged X-Forwarded-For header cannot reach this
   * check because the rate limiter reads only the resolved req.ip.
   */
  const rateLimitAllowlist = (env.RATE_LIMIT_ALLOWLIST ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);

  const rateLimits = {
    global: parseLimits(env.RATE_LIMIT_GLOBAL),
    keys: {},
    allowlist: rateLimitAllowlist,
  };

  // Build a set of configured key ids (uppercased) for validation
  const configuredKeyIds = new Set(apiKeys.map(k => k.id.toUpperCase()));

  for (const k of Object.keys(env)) {
    if (k.startsWith('RATE_LIMIT_') && k !== 'RATE_LIMIT_GLOBAL' && k !== 'RATE_LIMIT_ALLOWLIST') {
      const keyId = k.substring(11); // remove RATE_LIMIT_
      // Validate that the key id exists in configured API keys (case-insensitive)
      if (!configuredKeyIds.has(keyId.toUpperCase())) {
        throw new Error(
          `RATE_LIMIT_${keyId} is configured but no API key with id "${keyId}" exists in FACILITATOR_API_KEYS.`,
        );
      }
      rateLimits.keys[keyId.toUpperCase()] = parseLimits(env[k]);
    }
  }

  if (env.ENABLE_PUBNET === 'true') {
    const pubnetSecrets = parseSecrets(
      env,
      'FACILITATOR_SECRETS_PUBNET',
      'FACILITATOR_SECRET_PUBNET',
    );
    const pubnetFeeBumpSecret = parseOptionalSecret(env, 'FEE_BUMP_SECRET_PUBNET');
    if (!env.STELLAR_RPC_URL_PUBNET) {
      throw new Error(
        'ENABLE_PUBNET=true but STELLAR_RPC_URL_PUBNET is unset. ' +
          'Refusing to serve pubnet with the default public endpoint.',
      );
    }
    networks.push(PUBNET);
    perNetwork[PUBNET] = {
      secrets: pubnetSecrets,
      secret: pubnetSecrets[0],
      feeBumpSecret: pubnetFeeBumpSecret,
      rpcUrl: env.STELLAR_RPC_URL_PUBNET,
      horizonUrl: env.HORIZON_URL_PUBNET || 'https://horizon.stellar.org',
      // Calibrated 2026-11-19 against live Horizon /fee_stats (docs/PUBNET_FEE_CALIBRATION.md).
      // min: 5_056 stroops floor derived from p90 fee_charged (0% headroom applied).
      // defaultValue: 50_000 stroops ceiling derived with ~9.89x headroom over p90 to absorb surges.
      maxTransactionFeeStroops: parsePositiveInt(env.MAX_TX_FEE_STROOPS_PUBNET, {
        name: 'MAX_TX_FEE_STROOPS_PUBNET',
        defaultValue: DEFAULT_MAX_TX_FEE_STROOPS,
        min: 5_056,
        max: 10_000_000,
      }),
      keyManagerUrl: parseKeyManagerUrl(
        env.KEY_MANAGER_URL_PUBNET ?? env.KEY_MANAGER_URL,
        env.KEY_MANAGER_URL_PUBNET == null ? 'KEY_MANAGER_URL' : 'KEY_MANAGER_URL_PUBNET',
        { nodeEnv, allowedHosts: keyManagerAllowedHosts },
      ),
      pactContractId: parsePactContract(env.PACT_CONTRACT_ID_PUBNET, 'PACT_CONTRACT_ID_PUBNET'),
      pactMaxTransactionFeeStroops: parsePactFeeCeiling(
        env.PACT_MAX_TX_FEE_STROOPS_PUBNET,
        'PACT_MAX_TX_FEE_STROOPS_PUBNET',
      ),
      keyManagerPollIntervalMs: nonNegativeInt(
        env.KEY_MANAGER_POLL_INTERVAL_MS_PUBNET ?? env.KEY_MANAGER_POLL_INTERVAL_MS,
        { name: 'KEY_MANAGER_POLL_INTERVAL_MS_PUBNET', defaultValue: 0 },
      ),
    };
  }

  // Expose the resolved per-network fee ceilings to RateLimiter so fee
  // reservations use the exact caps facilitator.js enforces (#869).
  rateLimits.perNetwork = perNetwork;

  /**
   * Express `trust proxy` setting, from TRUST_PROXY.
   *
   * Behind a TLS terminator or load balancer, Express's default (off) makes
   * req.ip the proxy's address, which collapses every open-mode caller into a
   * single rate-limit bucket. The value must be specific — a hop count, a list
   * of proxy addresses, or an Express preset like "loopback" — never "true",
   * which trusts the leftmost X-Forwarded-For entry the client wrote itself.
   *
   * Unset means off, which is correct for docker-compose and local development
   * where the port is published directly with no proxy in front.
   */
  const rawTrustProxy = env.TRUST_PROXY?.trim();
  let trustProxy;
  if (rawTrustProxy) {
    if (/^(true|false|yes|no)$/i.test(rawTrustProxy)) {
      throw new Error(
        'TRUST_PROXY must be a hop count, a comma-separated proxy list, or an Express ' +
          `preset (loopback, linklocal, uniquelocal) — got "${rawTrustProxy}". ` +
          '"true" is forbidden: it trusts client-supplied X-Forwarded-For entries.',
      );
    }
    if (/^\d+$/.test(rawTrustProxy)) {
      trustProxy = Number(rawTrustProxy);
    } else {
      trustProxy = rawTrustProxy
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    }
  }

  /**
   * CORS policy.
   *
   * Origins allowed to call this service from browser JavaScript. Empty means
   * the public read routes fall back to `*` (they carry no credential worth
   * protecting) while the authenticated payment routes get no CORS grant at
   * all — see app.js for why the two route classes are decided separately.
   */
  const corsAllowedOrigins = (env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

  /**
   * Reranking requires an explicit endpoint (#170).
   *
   * `ENABLE_RERANKING=true` with no `RERANK_URL` is the configuration that made
   * search quality unmeasurable: the code guessed `${EMBEDDINGS_URL}/rerank` — a
   * path no rerank provider serves — and treated every failure as "carry on in
   * fused order". An instance that believes it is reranking and is not is worse
   * than one that never claimed to, so this fails at boot, where it costs a
   * restart, instead of silently at query time.
   */
  const rerankUrl = env.RERANK_URL?.trim() || null;
  if (env.ENABLE_RERANKING === 'true' && !rerankUrl) {
    throw new Error(
      'ENABLE_RERANKING=true but RERANK_URL is unset. RERANK_URL is the full URL of the ' +
        'rerank endpoint (nothing is inferred from EMBEDDINGS_URL). Set it, or unset ENABLE_RERANKING.',
    );
  }
  if (rerankUrl && !/^https?:\/\//i.test(rerankUrl)) {
    throw new Error(`RERANK_URL must be an absolute http(s) URL, got "${rerankUrl}".`);
  }

  return {
    port: parsePositiveInt(env.PORT, { name: 'PORT', defaultValue: 3402, min: 1, max: 65535 }),

    /**
     * Diagnostic log verbosity. Parsed leniently by src/log.js — an unknown
     * value falls back to 'info' so a typo never silently hides an outage.
     */
    logLevel: env.LOG_LEVEL ?? 'info',

    /**
     * When set, Prometheus metrics are served on this port (unauthenticated)
     * instead of on the public listener, so they need not be exposed publicly.
     * Unset means GET /metrics is served on PORT. See docs/OPERATIONS.md.
     */
    metricsPort: env.METRICS_PORT ? Number(env.METRICS_PORT) : null,

    /**
     * Bind address for the dedicated metrics listener (#491). Defaults to
     * loopback so a METRICS_PORT listener is off the public network unless
     * the operator opts into a wider bind explicitly (e.g.
     * METRICS_HOST=0.0.0.0). Unused when METRICS_PORT is unset.
     */
    metricsHost: (env.METRICS_HOST ?? '127.0.0.1').trim() || '127.0.0.1',

    /**
     * AUDIT_LOG_FILE: when set, every audit record is appended to this file as
     * well as written to stdout, giving the operator a separable retention
     * surface (#587). Unset keeps the pre-#587 behaviour exactly: stdout only,
     * no file created, no new boot requirement. An unwritable path is reported
     * once and audit continues on stdout — see src/audit.js.
     */
    auditLogFile: env.AUDIT_LOG_FILE?.trim() || null,

    /**
     * Deployment environment. Unset in the Docker image by default; only used
     * here to decide whether a local .env file is loaded and whether HSTS is
     * sent. Never gate error-detail behaviour on it — see app.js.
     */
    nodeEnv,
    cors: { allowedOrigins: corsAllowedOrigins },
    networks,
    perNetwork,
    trustProxy,
    rpcForceIpv4: env.RPC_FORCE_IPV4 !== 'false',

    /**
     * HMAC key for client-IP pseudonymisation (#204). Unset (the default) means
     * the server derives a key from the facilitator signer secret, so IPs are
     * still pseudonymised with no new configuration. Set it when you want the
     * key under your own rotation policy, independent of the signer. Changing
     * it re-keys every rate-limit bucket — see docs/PRIVACY.md.
     */
    ipHashSecret: env.IP_HASH_SECRET || null,

    /** Optional shared stores. Unset means in-memory, single-instance. */
    redisUrl: env.REDIS_URL || null,
    databaseUrl: env.DATABASE_URL || null,

    /**
     * Two-tier catalog search cache (#392). Off by default so the behaviour
     * change is opt-in: with it on, a discovery search can be answered from
     * this process's L1 for up to CATALOG_CACHE_L1_TTL_MS, and from a shared
     * L2 for up to 60s. Freshness is still guaranteed by the catalog write
     * version, which is part of the cache key — the TTLs only bound memory and
     * bound how long a *missed* cross-node invalidation can linger.
     *
     * Set CATALOG_SEARCH_CACHE=1 to enable. It implies a shared L2 only when
     * REDIS_URL is also set; without it this is a per-process L1, which is
     * still the majority of the win because discovery traffic is repetitive.
     */
    catalogSearchCache: env.CATALOG_SEARCH_CACHE === '1' || env.CATALOG_SEARCH_CACHE === 'true',

    /**
     * CQRS read replica (#121): when DATABASE_URL_REPLICA is set, settlement
     * status reads and the reconciliation sweep are routed to a read replica
     * instead of the primary, so history queries stop contending with writes.
     * Unset means single-pool (reads and writes on the primary).
     */
    databaseReplicaUrl: env.DATABASE_URL_REPLICA || null,

    /**
     * CQRS read-after-write tolerance (#121): how long a status read retries a
     * replica that hasn't propagated a recent write before falling back to the
     * primary (default 1000 ms). Only meaningful when DATABASE_URL_REPLICA is
     * set.
     */
    settlementReplicaLagMs: Number(env.SETTLEMENT_REPLICA_LAG_MS ?? 1000),
    rateLimitStore: env.RATE_LIMIT_STORE || 'memory',

    /**
     * Outbox worker poll cadence (#123). Only relevant when DATABASE_URL is
     * set (the outbox table lives in Postgres).
     */
    outboxPollIntervalMs: Number(env.OUTBOX_POLL_INTERVAL_MS ?? 5_000),

    /**
     * HashiCorp Vault integration (#127): dynamically generated Postgres
     * credentials instead of a long-lived password in DATABASE_URL.
     *
     * Configured by VAULT_ADDR. When set, DATABASE_URL must carry host and
     * database only (no userinfo) — the username/password come from the Vault
     * database secrets engine at runtime, live in memory only, and are rotated
     * as the lease expires. The AppRole role_id/secret_id below are the
     * bootstrap credentials the orchestrator injects; the dynamically
     * generated credentials never touch the environment or the logs.
     */
    vault: env.VAULT_ADDR
      ? (() => {
          const roleId = env.VAULT_APPROLE_ROLE_ID;
          const secretId = env.VAULT_APPROLE_SECRET_ID;
          if (!roleId || !secretId) {
            throw new Error(
              'VAULT_ADDR is set but VAULT_APPROLE_ROLE_ID and VAULT_APPROLE_SECRET_ID are not. ' +
                'AppRole authentication requires both (generate a secret_id with ' +
                '`vault write -f auth/approle/role/<role>/secret-id`).',
            );
          }
          if (!env.DATABASE_URL) {
            throw new Error(
              'VAULT_ADDR is set but DATABASE_URL is not. Vault supplies the database ' +
                'credentials; DATABASE_URL still declares host/port/database (without userinfo).',
            );
          }
          if (vaultUrlHasUserinfo(env.DATABASE_URL)) {
            throw new Error(
              'DATABASE_URL must not embed credentials when VAULT_ADDR is set: ' +
                'Vault is the source of database credentials and a hardcoded userinfo would ' +
                'silently bypass it. Use postgres://host:port/database and let Vault supply user/password.',
            );
          }
          return {
            address: env.VAULT_ADDR,
            namespace: env.VAULT_NAMESPACE || undefined,
            roleId,
            secretId,
            dbMount: env.VAULT_DB_MOUNT ?? 'database',
            dbRole: env.VAULT_DB_ROLE ?? 'facilitator',
            pollIntervalMs: Number(env.VAULT_POLL_INTERVAL_MS ?? 10_000),
          };
        })()
      : null,

    /**
     * Redlock nodes (#116): comma-separated independent Redis masters. Quorum
     * needs a majority, so three or more is the intended shape. Empty means
     * in-process locking only (single instance).
     */
    redisNodes: (env.REDIS_NODES ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),

    /**
     * Multi-region failover (#126).
     *
     * REGION: this instance's region identifier (e.g. "us-east-1"). Unset
     * means single-region; the CRDT rate limit store and failover health
     * checker are disabled.
     *
     * REGIONS: comma-separated list of all regions and their priorities.
     * Format: region:priority:healthUrl — e.g.
     *   us-east-1:1:http://us-east-1.facilitator.example.com
     *   eu-west-1:2:http://eu-west-1.facilitator.example.com
     *
     * RATE_LIMIT_STORE: when set to "crdt" (with DATABASE_URL pointing to a
     * CockroachDB or multi-region Postgres cluster), uses the CRDT G-Counter
     * store for region-aware rate limiting that survives partitions.
     */
    region: env.REGION || null,
    regions: (env.REGIONS ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(entry => {
        const parts = entry.split(':');
        return {
          region: parts[0],
          priority: Number(parts[1]) || 1,
          url: parts.slice(2).join(':') || null,
        };
      }),

    /**
     * Kafka (#117). Brokers unset means webhooks are delivered directly,
     * fire-and-forget, still off the critical path but without durability.
     */
    kafka: {
      brokers: (env.KAFKA_BROKERS ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean),
      clientId: env.KAFKA_CLIENT_ID ?? 'x402-facilitator-stellar',
      topic: env.KAFKA_WEBHOOK_TOPIC ?? 'x402-webhook-delivery',
      groupId: env.KAFKA_WEBHOOK_GROUP_ID ?? 'x402-webhook-dispatchers',
      /** Broker-level DLQ topic (#DLQ). Unset means no broker-side DLQ topic. */
      dlqTopic: env.KAFKA_WEBHOOK_DLQ_TOPIC || null,
    },

    /** Default webhook receiver (#117); events may carry their own url. */
    webhookUrl: env.WEBHOOK_URL || null,

    /**
     * Dead-letter queue (#DLQ). Only relevant when DATABASE_URL is set (the
     * dead_letters table lives in Postgres, migration 007) — without it,
     * exhausted messages are still logged and dropped, the pre-DLQ behaviour.
     */
    dlq: {
      pollIntervalMs: Number(env.DLQ_POLL_INTERVAL_MS ?? 10_000),
      maxRetryAttempts: Number(env.DLQ_MAX_RETRY_ATTEMPTS ?? 5),
      baseBackoffMs: Number(env.DLQ_BASE_BACKOFF_MS ?? 30_000),
      /** pending+exhausted depth that trips the alert; 0 disables the check. */
      alertThreshold: Number(env.DLQ_ALERT_THRESHOLD ?? 50),
    },

    /**
     * Caller authentication. Unset means open, which is correct for a free
     * testnet instance and wrong for anything else — so the server logs loudly
     * when it is unset (RFP §3.1: the mechanism must be documented and
     * configurable).
     */
    apiKeys,
    rateLimits,
    embeddingsUrl: env.EMBEDDINGS_URL || null,
    embeddingsTimeoutMs: Number(env.EMBEDDINGS_TIMEOUT_MS ?? 3000),
    catalogMaxResourcesPerPayTo: Number(env.CATALOG_MAX_RESOURCES_PER_PAYTO ?? 50),
    /**
     * How long a verify-only (provisional) catalog listing lives before it is
     * hidden and pruned if no settlement promotes it (#140). A verify moves no
     * money, so a listing it creates must not live forever.
     */
    catalogVerifyTtlMs: Number(env.CATALOG_VERIFY_TTL_MS ?? 24 * 60 * 60 * 1000),

    /**
     * Cross-encoder rerank endpoint (#170). A FULL URL to a rerank service —
     * deliberately not derived from EMBEDDINGS_URL: the previous code POSTed to
     * `${EMBEDDINGS_URL}/rerank`, a path invented for a hypothetical provider,
     * and swallowed every failure. Unset means no reranking; set it and
     * ENABLE_RERANKING=true to run the second pass. The accepted request and
     * response shapes are documented in docs/BAZAAR.md.
     */
    rerankUrl,
    enableReranking: env.ENABLE_RERANKING === 'true',

    /**
     * Discovery caching (#200). Applied to GET /discovery/resources and
     * GET /discovery/search: the Cache-Control max-age and the
     * stale-while-revalidate window. Values belong in config, not hardcoded —
     * an operator running a fast-moving catalog wants something different from
     * one running a static demo. Defaults: 60s max-age, 300s
     * stale-while-revalidate. max-age=0 disables client-side caching entirely
     * (the ETag/304 revalidation still works — it just requires a round trip).
     * A typo (or a negative value) stops the process at boot naming the
     * variable and the raw value; an absent or blank variable takes the
     * default (#674).
     */
    discoveryCache: {
      maxAgeSeconds: nonNegativeInt(env.DISCOVERY_CACHE_MAX_AGE_SECONDS, {
        name: 'DISCOVERY_CACHE_MAX_AGE_SECONDS',
        defaultValue: 60,
      }),
      staleWhileRevalidateSeconds: nonNegativeInt(env.DISCOVERY_CACHE_STALE_SECONDS, {
        name: 'DISCOVERY_CACHE_STALE_SECONDS',
        defaultValue: 300,
      }),
    },

    shutdownGraceMs: Number(env.SHUTDOWN_GRACE_MS ?? 15_000),
    requestTimeoutMs: Number(env.REQUEST_TIMEOUT_MS ?? 30_000),

    /**
     * Degraded-mode policy for settlement (#10, tracked in #19).
     *
     * When a durable settlement store was configured (`DATABASE_URL` set) but it
     * is currently unreachable, settling without a record risks double-settling
     * on retry. With this flag on, `/settle` refuses fast with
     * `settlement_store_unavailable` (503) instead of falling back to a
     * process-local record. `/verify` is unaffected — it reads nothing durable.
     *
     * Default off: an instance that never expected a durable store (open testnet,
     * `DATABASE_URL` unset) must not start refusing to settle. Turn this on for
     * any deployment that relies on the store for idempotency/audit.
     */
    requireDurableSettlementStore: env.SETTLE_REQUIRE_DURABLE_STORE === 'true',
  };
}
