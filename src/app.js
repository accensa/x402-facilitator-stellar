import Fastify from 'fastify';
import { exactPactRecord, exactPactStoreFor, pageQuery } from './pactwright/exact-pacts.js';
import compress from '@fastify/compress';
import { validateForCatalog } from './catalog/validation.js';
import {
  encodeExtensionResponses,
  MAX_EXTENSION_RESPONSES_HEADER_BYTES,
} from './catalog/extension-responses.js';
import { createAuditLogger } from './audit.js';
import { createReadinessChecker } from './readiness.js';
import { createRequestLog } from './log.js';
import { createMetrics, signerMetrics } from './metrics.js';
import { createIpPseudonymizationHook, createIpPseudonymizer } from './ip.js';
import { createTrustProxyHook } from './trust-proxy.js';
import { lockKeyFor } from './distributed-lock.js';
import { InvalidIdempotencyKeyError, validateIdempotencyKey } from './idempotency.js';
import { requestState } from './request-state.js';
import { buildSettlementStore } from './store/index.js';
import { registerDlqRoutes } from './dlq/routes.js';
import { annotateSpan, withRequestSpan, tracedSchemeCall } from './tracing.js';
import { createCorsHook, createPreflightHandler } from './cors.js';
import { createAuthMiddlewareWithJwt } from './auth-http.js';
import { handleRateLimit, rejectRateLimited } from './rate-limit-http.js';
import { createPactSubmitter } from './pact-scheme.js';
import { applyDiscoveryCache } from './catalog/discovery-cache.js';
import {
  BODY_LIMIT_BYTES,
  PAYMENT_BODY_SCHEMA,
  readPaymentBody,
  readDiscoveryBody,
} from './payment-body.js';

/**
 * Meaningful message extraction for anything a collaborator throws (#369).
 *
 * `String(err)` turns a thrown object into '[object Object]', which tells a
 * client nothing. Errors keep their message (they are already meaningful);
 * every other value is JSON-stringified so the caller still receives the
 * content, and a value JSON cannot represent falls back to String().
 *
 * @param {unknown} err - the thrown value
 * @returns {string} a message that always carries the error's content
 */
function describeThrown(err) {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (typeof err === 'object' && err !== null) {
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/**
 * The one timeout error /verify has always mapped to `request_timeout`.
 *
 * Kept as a factory next to {@link withRequestTimeout} so every site that
 * passes it produces the same code and message, independent of the route.
 *
 * @returns {Error} an error carrying `code: 'REQUEST_TIMEOUT'`
 */
function requestTimeoutError() {
  const err = new Error('request timeout');
  err.code = 'REQUEST_TIMEOUT';
  return err;
}

/**
 * Runs one unit of work inside the per-request budget (`REQUEST_TIMEOUT_MS`).
 *
 * This is the transport's single timeout implementation (#671): /verify,
 * /settle and the catalog reads all race their collaborator against the same
 * timer. The timer is always cleared — operation settles, rejects, throws
 * synchronously or the budget expires — so slow calls cannot accumulate
 * pending timers. `onTimeout` builds the error the caller's existing handler
 * already branches on, which keeps every route's reason codes exactly as they
 * were.
 *
 * @param {Function} operation - starts the work; called immediately
 * @param {{timeoutMs: number, onTimeout: Function}} options
 * @returns {Promise<unknown>} the operation's result
 */
function withRequestTimeout(operation, { timeoutMs, onTimeout }) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
  });
  try {
    return Promise.race([operation(), timeoutPromise]).finally(() => clearTimeout(timer));
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

/**
 * Renders the full Prometheus exposition served on every /metrics surface
 * (#492).
 *
 * Both the app's GET /metrics route and the dedicated METRICS_PORT listener
 * in server.js must serve the same series: the registry plus the
 * signer-selection series. A future metric added to only one surface would
 * silently drop alert data on the other, so there is exactly one function
 * that builds the exposition and both listeners call it.
 *
 * @param {object} metricsRegistry - registry from createMetrics()
 * @returns {string} full Prometheus exposition text
 */
export function renderFullMetrics(metricsRegistry) {
  return sortExpositionByMetricName(metricsRegistry.render() + signerMetrics.toPrometheusText());
}

/**
 * Orders a Prometheus text exposition by metric family name (#949).
 *
 * The registry renders in insertion order, so a metric registered lazily moves
 * every family after it and two scrapes of the same process stop diffing
 * cleanly. A family is the `# HELP` line plus everything up to the next one
 * (its `# TYPE` and every sample), and families are kept whole: the order of
 * samples inside one (a histogram's buckets, then `_sum`, then `_count`) is part
 * of the format and is not touched. Names are compared by UTF-16 code unit
 * rather than locale, so the order is the same on every host. Text before the
 * first `# HELP` line is kept in front, and no line is dropped or added.
 *
 * @param {string} text - Prometheus exposition text
 * @returns {string} the same lines with families ordered by name
 */
function sortExpositionByMetricName(text) {
  const lines = text.split('\n');
  const preamble = [];
  const families = [];
  for (const line of lines) {
    const help = /^# HELP (\S+)/.exec(line);
    if (help) families.push({ name: help[1], lines: [line] });
    else if (families.length === 0) preamble.push(line);
    else families[families.length - 1].lines.push(line);
  }
  // A trailing newline leaves one empty element at the end of the last family;
  // take it off so it is re-added once, after the sort, not in the middle.
  const endsWithNewline = text.endsWith('\n');
  if (endsWithNewline) {
    const target = families.length > 0 ? families[families.length - 1].lines : preamble;
    target.pop();
  }
  families.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out = [...preamble, ...families.flatMap(f => f.lines)].join('\n');
  return endsWithNewline ? out + '\n' : out;
}

/**
 * Creates a database health check function.
 * @param {string} databaseUrl - postgres connection string
 * @returns {Function} async () => { ok: boolean, error?: string }
 */
export function createDbHealthCheck(databaseUrl) {
  return async () => {
    let pool;
    try {
      const { default: pg } = await import('pg');
      pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
      await pool.query('SELECT 1');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      // Also on failure: a pool left open per failed probe would leak one
      // connection slot for every readiness poll while the database struggles.
      await pool?.end().catch(() => {});
    }
  };
}

/** Upper bound on each Redis step of a readiness probe, in milliseconds. */
const REDIS_HEALTH_TIMEOUT_MS = 2_000;

/**
 * Creates a Redis health check function.
 *
 * Each probe opens its own short-lived connection and gives up after the first
 * failed attempt, so an unreachable Redis is reported instead of retried.
 * @param {string} redisUrl - Redis connection URL
 * @returns {Function} async () => { ok: boolean, error?: string }
 */
export function createRedisHealthCheck(redisUrl) {
  return async () => {
    let client;
    let connectionError;
    try {
      const { default: Redis } = await import('ioredis');
      client = new Redis(redisUrl, {
        lazyConnect: true,
        connectTimeout: REDIS_HEALTH_TIMEOUT_MS,
        commandTimeout: REDIS_HEALTH_TIMEOUT_MS,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
      });
      // connect() rejects with a generic "Connection is closed."; the reason
      // (ECONNREFUSED, WRONGPASS, ...) only arrives on the error event.
      client.on('error', err => {
        connectionError = err;
      });
      await client.connect();
      await client.ping();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (connectionError ?? err).message };
    } finally {
      client?.disconnect();
    }
  };
}

/**
 * Creates a rate limiter backend health check function.
 * @param {string} databaseUrl - postgres connection string for the rate limiter store
 * @returns {Function} async () => { ok: boolean, error?: string }
 */
export function createRateLimiterHealthCheck(databaseUrl) {
  return createDbHealthCheck(databaseUrl);
}

/**
 * Routes kept out of the payment metrics (#494).
 *
 * `/metrics`, `/healthz` and `/readyz` are operational probes: the Docker
 * HEALTHCHECK, the 1-minute external probe docs/OPERATIONS.md commits to, and
 * every Kubernetes readiness poll hit them constantly, and counting that
 * traffic into `x402_requests_total` would move the counter the payment
 * dashboards and alerts read.
 *
 * The set once named `/health/ready` — a path no route in this server
 * registers — so every readiness poll instead landed in
 * `x402_requests_total{route="/readyz"}`. It is exported so
 * test/observability.test.js can pin every entry to a route the app actually
 * registers: a stale name fails CI rather than silently rejoining the counter,
 * and a dropped name fails the probe assertions in the same file.
 *
 * @type {ReadonlySet<string>}
 */
export const OPERATIONAL_ROUTES = new Set(['/metrics', '/healthz', '/readyz']);

/**
 * Adds attributes to the span that is currently active and does nothing when
 * there is none. The surrounding request span is opened by withRequestSpan (and
 * the scheme call's own span by tracedSchemeCall), so this is the cheap way for
 * a route to tag itself — route name, tenant id — without threading the span
 * through every handler signature.
 *
 * Takes its collaborators rather than reaching for module state, which is what
 * makes the surface testable: a test can supply a facilitator that throws, a
 * rate limiter already at its ceiling, or a catalog that rejects a write,
 * without a network, a keypair or a subprocess.
 *
 * @param {object} config - resolved config from resolveConfig()
 * @param {{verify: Function, settle: Function, getSupported: Function}} facilitator
 * @param {object} rateLimiter - RateLimiter, or a stub with the same surface
 * @param {{keyFor: Function, listResources: Function, search?: Function, getResource?: Function, getVersion?: Function, getLastModified?: Function}} catalog
 * @param {{keyFor: Function, begin: Function, complete: Function}} [idempotency]
 * @param {object} [extras] - optional collaborators
 * @returns {Promise<import('fastify').FastifyInstance>}
 */
export async function createApp(
  config,
  facilitator,
  rateLimiter,
  catalog,
  idempotency,
  extras = {},
) {
  const {
    distributedLock = null,
    webhooks = null,
    dlq = null,
    failoverHealth = null,
    settlementStore = extras.settlementStore ?? buildSettlementStore(config),
    assetCaches = extras.assetCaches ?? {},
    // network → current PactStellarScheme (or undefined); read per request so key refreshes apply.
    pactSchemeFor = () => undefined,
  } = extras;
  // Pactwright exact-refund pacts (ADR-026): what the seller said, next to what was settled.
  const exactPacts = extras.exactPactStore ?? exactPactStoreFor(config, settlementStore);

  // Observability collaborators.
  const logger = extras.logger ?? createRequestLog({ level: config.logLevel ?? 'info' });
  const metrics = extras.metrics ?? createMetrics();
  const signers = extras.signers ?? {};
  const ipPseudonymizer = extras.ipPseudonymizer ?? createIpPseudonymizer();

  // Seed the signer-inflight series at zero for every configured signer.
  for (const [network, signer] of Object.entries(signers)) {
    if (signer) metrics.setSignerInflight({ network, signer, value: 0 });
  }

  const serveMetrics = extras.serveMetrics !== false;

  // #392: the catalog search cache is an optional decorator around the store,
  // so the metrics registry is attached here — app.js owns the registry, and
  // server.js (which builds the cache) does not. No-ops on a plain store.
  if (typeof catalog?.searchCache?.onLookup !== 'undefined') {
    catalog.searchCache.onLookup = lookup => metrics.incCatalogCacheLookup(lookup);
  }

  const app = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    logger: false,
    ajv: {
      customOptions: {
        removeAdditional: false,
        coerceTypes: false,
        allErrors: true,
      },
    },
  });

  await app.register(compress);

  /**
   * Request logging (#78/#86 lineage): one redacted line per request. The
   * middleware from logger.js speaks the Node req/res pair; Fastify exposes
   * exactly that as request.raw / reply.raw, so the same redaction choke point
   * serves both frameworks unchanged.
   */
  // In-flight request gauge, decorated onto the instance rather than exported:
  // server.js reads it from the forced-exit path to report how much work a
  // shutdown deadline is about to cut off. Incremented in onRequest and
  // decremented in onResponse, clamped at zero so a stray decrement cannot
  // drive it negative.
  let activeRequestCount = 0;
  app.decorate('getInFlightCount', () => activeRequestCount);

  app.addHook('onRequest', (req, reply, done) => {
    activeRequestCount++;
    const span = logger.begin(req);
    req.span = span;
    reply.header('X-Request-Id', span.requestId);
    requestState.run({ submitted: false }, () => {
      done?.();
    });
  });

  app.addHook('onResponse', (req, reply, done) => {
    activeRequestCount = Math.max(0, activeRequestCount - 1);
    const span = req.span;
    if (!span) return done?.();

    const status = reply.statusCode;
    const outcome = span.outcome ?? (status >= 500 ? 'error' : status >= 400 ? 'rejected' : 'ok');
    const reason =
      span.reason ?? (status >= 500 ? 'server_error' : status >= 400 ? 'client_error' : 'none');

    logger.finish(span, { outcome, reason });

    if (!OPERATIONAL_ROUTES.has(span.route)) {
      metrics.incRequests({
        route: span.route,
        network: span.network ?? 'unknown',
        outcome,
        reason: span.reason ?? reason,
      });
      metrics.observeRequestDuration({
        route: span.route,
        network: span.network ?? 'unknown',
        durationSeconds: (Date.now() - span.startedAt) / 1000,
      });
      if (span.route === '/settle' && span.settleOutcome) {
        metrics.incSettlements({
          network: span.network ?? 'unknown',
          outcome: span.settleOutcome,
        });
        if (span.settleOutcome === 'settled' && typeof span.feeStroops === 'number') {
          metrics.observeSettlementFee({
            network: span.network ?? 'unknown',
            feeStroops: span.feeStroops,
          });
        }
      }
    }

    done?.();
  });

  const audit = extras.audit ?? createAuditLogger({ file: config.auditLogFile });
  // The limiter audits trusted-CIDR bypasses (#410). Stubs used by tests have
  // no setAudit, so this stays optional.
  rateLimiter?.setAudit?.(audit);
  if (typeof app.decorate === 'function') app.decorate('auditLogger', audit);

  const readiness =
    extras.readiness ??
    (Array.isArray(config.networks) && config.perNetwork
      ? createReadinessChecker(config, {
          breakerStates: extras.breakerStates ?? (() => null),
          catalog,
          db:
            extras.dbHealthCheck ??
            (config.databaseUrl ? createDbHealthCheck(config.databaseUrl) : null),
          redis:
            extras.redisHealthCheck ??
            (config.redisUrl ? createRedisHealthCheck(config.redisUrl) : null),
          rateLimiterBackend:
            extras.rateLimiterHealthCheck ??
            (config.databaseUrl && config.rateLimitStore === 'postgres'
              ? createRateLimiterHealthCheck(config.databaseUrl)
              : null),
        })
      : null);

  // Decorated rather than kept local: server.js reads app.readiness during
  // graceful shutdown to flip the probe into its shutting-down state, so the
  // load balancer stops sending new work before the drain starts.
  app.decorate('readiness', readiness);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (config.nodeEnv === 'production') {
      reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    }
  });

  // Client-IP resolution behind reverse proxies and CDNs (src/trust-proxy.js)
  // is the single choke point that decides what req.ip may mean. It runs
  // ahead of the pseudonymiser below so every consumer — the rate limiter's
  // bucket key, audit actors — sees the resolved, spoof-resistant address.
  app.addHook('onRequest', createTrustProxyHook(config.trustProxy));

  app.addHook('onRequest', createIpPseudonymizationHook(ipPseudonymizer, audit));

  const cors = createCorsHook(config.cors);
  const preflight = createPreflightHandler(config.cors);
  const { requireApiKey, requireApiKeyStrict } = createAuthMiddlewareWithJwt({ config, audit });

  /**
   * Writes the bounded EXTENSION-RESPONSES header (#202).
   *
   * Stays lazy (#368): the envelope is still only encoded when Fastify
   * serializes the header, so the common case — a caller that never reads the
   * header — still pays nothing. For an envelope that fits, the bytes are
   * identical to the previous eager encoding; the bounding only engages when
   * the value would have exceeded MAX_EXTENSION_RESPONSES_HEADER_BYTES, which
   * is the case that used to get the whole response killed by a proxy.
   */
  function writeExtensionResponses(reply, outcome) {
    reply.header('EXTENSION-RESPONSES', {
      toString() {
        const { header, omitted } = encodeExtensionResponses(outcome);
        if (omitted) {
          console.warn(
            `[Catalog] EXTENSION-RESPONSES exceeded ${MAX_EXTENSION_RESPONSES_HEADER_BYTES} bytes; omitted: ${omitted}`,
          );
        }
        return header;
      },
    });
  }

  /**
   * Catalogs a resource declared in a payment, off the hot path (#140, #146).
   */
  async function processCataloging(req, body, reply, source = 'verify') {
    try {
      const network = body.paymentRequirements?.network ?? config.networks[0];
      const assetCache = assetCaches[network];
      let assetDecimalsMap = null;
      if (assetCache) {
        // Build a synchronous map of known asset decimals for validation
        assetDecimalsMap = {};
        for (const [asset, cached] of assetCache.cache) {
          if (cached.expiresAt > Date.now()) {
            assetDecimalsMap[asset] = cached.decimals;
          }
        }
        // Ensure native XLM is always present
        assetDecimalsMap.native = 7;
      }
      const validation = validateForCatalog(
        body.paymentPayload,
        body.paymentRequirements,
        assetDecimalsMap,
      );
      const outcome = {};

      if (validation.hardDrop) {
        if (validation.reason === 'missing_or_invalid_discovery_extension') {
          outcome.status = 'not attempted';
        } else {
          outcome.status = 'rejected';
          outcome.code = validation.reason;
          console.warn(`[Catalog] Hard drop: ${validation.reason}`);
        }
      } else {
        const checkResult = await rateLimiter.checkCatalog(req);
        if (!checkResult.allowed) {
          outcome.status = 'rejected';
          outcome.code = 'catalog_rate_limited';
          outcome.reason = checkResult.reason;
          console.warn('[Catalog] Rate limit exceeded for caller');
          audit('rate_limit_rejected', {
            actor: req.keyId ?? `ip:${req.ip}`,
            route: 'catalog',
            reason: checkResult.reason,
            outcome_override: outcome.code,
          });
        } else {
          if (validation.softDrops.length > 0) {
            outcome.status = 'partially landed';
            outcome.code = 'catalog_partial';
            outcome.reason = `Dropped fields: ${validation.softDrops.join(', ')}`;
            console.warn(
              `[Catalog] Soft drops for ${validation.resource.url}: ${validation.softDrops.join(', ')}`,
            );
          } else {
            outcome.status = 'landed';
            outcome.code = 'catalog_success';
          }

          // Truncations are reported alongside drops but never conflated with
          // them (#219): the field landed, shortened. A seller reading
          // "dropped: description" would go looking for a field that is still
          // there.
          if (validation.truncations.length > 0) {
            if (outcome.status === 'landed') {
              outcome.status = 'partially landed';
              outcome.code = 'catalog_partial';
              outcome.reason = `Truncated fields: ${validation.truncations.join(', ')}`;
            }
            outcome.truncated = [...validation.truncations];
            console.warn(
              `[Catalog] Truncated fields for ${validation.resource.url}: ${validation.truncations.join(', ')}`,
            );
          }

          await rateLimiter.recordCatalog(req);

          Promise.resolve().then(async () => {
            try {
              const existing = await catalog.getResource?.(
                validation.resource.url,
                validation.resource.toolName ?? null,
              );
              await catalog.upsertResource(validation.resource, source);
              // Tell the search cache the catalog moved (#392). The local
              // version bump already makes stale entries unreachable; this
              // publishes so *other* replicas drop their L1 now instead of on
              // their next miss. Best-effort and never on the payment path.
              await catalog.searchCache?.invalidate({ reason: `cataloging:${source}` });
              audit('catalog_write', {
                actor: req.keyId ?? `ip:${req.ip}`,
                source,
                url: validation.resource.url,
                tool_name: validation.resource.toolName ?? null,
                overwritten: Boolean(existing),
              });
            } catch (err) {
              console.warn(`[Catalog] Async cataloging failed: ${err.message}`);
            }
          });
        }
      }

      // Encoded lazily (#368) and bounded (#202) — see
      // writeExtensionResponses. For an envelope that fits, the value is
      // byte-identical to the previous eager encoding (asserted in app.test.js,
      // 'the lazy EXTENSION-RESPONSES encoding is byte-identical').
      writeExtensionResponses(reply, outcome);
    } catch (err) {
      console.error('[Catalog] Unhandled error during processCataloging:', err);
      try {
        writeExtensionResponses(reply, { status: 'not attempted' });
      } catch (headerErr) {
        console.error('[Catalog] Failed to write EXTENSION-RESPONSES fallback:', headerErr);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Core and Operational Routes
  // ---------------------------------------------------------------------------

  /**
   * GET /healthz — liveness, and the one probe that never fails.
   *
   * It answers as long as the event loop is serving requests, which is exactly
   * what an orchestrator needs to decide "restart this container" (see the
   * Dockerfile HEALTHCHECK): a dependency outage must not be reported here, or a
   * restart loop would make someone else's RPC outage worse. Dependency state
   * belongs on /readyz below.
   */
  app.get('/healthz', async () => ({ ok: true }));

  app.get('/readyz', async (_req, reply) => {
    if (!readiness) {
      const response = {
        ok: false,
        status: 'not_ready',
        reason: 'readiness_not_configured',
      };
      if (failoverHealth) {
        response.failover = failoverHealth.getState();
      }
      return reply.code(503).send(response);
    }
    try {
      const report = await readiness.check();
      if (failoverHealth) {
        report.failover = failoverHealth.getState();
      }
      return reply.code(report.ok ? 200 : 503).send(report);
    } catch (err) {
      return reply.code(503).send({ ok: false, status: 'not_ready', error: err.message });
    }
  });

  app.get('/supported', { onRequest: cors('public') }, async () => facilitator.getSupported());

  // POST /pact/submit (docs/scheme_pact_stellar.md): fee-sponsored follow-up calls on the
  // configured Pactwright `pact` contract. Same API keys, rate limits and daily fee budget as
  // /settle; the facilitator only pays the fee and is never a party to the call.
  app.post(
    '/pact/submit',
    {
      onRequest: cors('authenticated'),
      preHandler: requireApiKey,
      schema: {
        body: {
          type: 'object',
          required: ['network', 'transaction'],
          additionalProperties: false,
          properties: {
            network: { type: 'string', minLength: 1, maxLength: 64 },
            transaction: { type: 'string', minLength: 1, maxLength: 65_536 },
          },
        },
      },
      attachValidation: true,
    },
    async (req, reply) => {
      if (req.validationError) {
        return reply.code(400).send({
          success: false,
          errorReason: 'invalid_request',
          errorMessage: req.validationError.message,
        });
      }
      const { network, transaction } = req.body;
      const scheme = pactSchemeFor(network);
      if (!scheme) {
        return reply.code(404).send({ success: false, errorReason: 'pact_scheme_not_configured' });
      }
      const check = await rateLimiter.checkSettle(req, network);
      if (!check.allowed) return rejectRateLimited(req, reply, '/pact/submit', check, audit);
      const result = await createPactSubmitter(scheme).submit(network, transaction);
      const recorded = await rateLimiter.recordSettle(req, result.success ? result.feeStroops : 0);
      const limited = handleRateLimit(reply, recorded, check);
      if (limited) return limited;
      return reply.code(result.success ? 200 : 400).send(result);
    },
  );

  app.get(
    '/usage',
    // Authenticated class, as src/cors.js and docs/AUTHENTICATION.md both
    // classify it: a key-carrying route never defaults open.
    { onRequest: cors('authenticated'), preHandler: requireApiKeyStrict },
    async req => {
      annotateSpan({ 'tenant.id': req.keyId ?? 'open', 'http.route': '/usage' });
      return rateLimiter.getUsage(req.keyId);
    },
  );

  if (serveMetrics) {
    app.get('/metrics', async (_req, reply) => {
      reply.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      return reply.send(renderFullMetrics(metrics));
    });
  }

  /**
   * POST /verify — check a payment payload against its requirements without
   * moving funds.
   *
   * The ordering is load-bearing, not incidental:
   *   1. the rate-limit check runs before the body is even shaped, so the
   *      cheapest rejection wins and a flooding caller cannot make us parse;
   *   2. the body goes through both validation layers (see readPaymentBody);
   *   3. the scheme call races a request timeout, so a stalled Horizon cannot
   *      hold a worker open indefinitely;
   *   4. the outcome is answered 200 with `isValid: false` rather than an HTTP
   *      error — to an agent a 5xx is indistinguishable from the facilitator
   *      being down, whereas a reason code is something it can branch on;
   *   5. only a valid result is catalogued, and that cataloguing happens off the
   *      hot path (a verify proves nothing was paid, so the entry stays
   *      provisional — see processCataloging).
   *
   * An exception escaping the scheme call is mapped onto a reason code and still
   * answered 200 with `isValid: false`, so an upstream failure never becomes
   * indistinguishable from a failure of this transport.
   */
  app.post(
    '/verify',
    {
      onRequest: cors('authenticated'),
      preHandler: requireApiKey,
      schema: { body: PAYMENT_BODY_SCHEMA },
      attachValidation: true,
    },
    async (req, reply) => {
      return withRequestSpan(`HTTP ${req.method} /verify`, req, reply, async () => {
        const check = await rateLimiter.checkVerify(req);
        if (!check.allowed) return rejectRateLimited(req, reply, '/verify', check, audit);

        const body = readPaymentBody(req, reply, config, 'verify');
        if (!body) return reply;

        if (req.span) {
          req.span.network = body.paymentRequirements.network;
          req.span.scheme = body.paymentRequirements.scheme;
        }

        try {
          const recorded = await rateLimiter.recordVerify(req);
          const limited = handleRateLimit(reply, recorded, check);
          if (limited) return limited;

          metrics.incActiveVerifications();
          let result;
          try {
            result = await withRequestTimeout(
              () =>
                tracedSchemeCall(
                  'verify',
                  body.paymentRequirements.network,
                  () => facilitator.verify(body.paymentPayload, body.paymentRequirements),
                  { 'tenant.id': req.keyId ?? 'open' },
                ),
              { timeoutMs: config.requestTimeoutMs ?? 30_000, onTimeout: requestTimeoutError },
            );
          } finally {
            metrics.decActiveVerifications();
          }

          if (req.span) {
            req.span.outcome = result.isValid ? 'ok' : 'rejected';
            req.span.reason = result.isValid ? 'none' : (result.invalidReason ?? 'invalid');
          }

          audit('verification', {
            actor: req.keyId ?? `ip:${req.ip}`,
            outcome: result.isValid ? 'valid' : 'invalid',
            invalid_reason: result.invalidReason ?? null,
            network: body.paymentRequirements.network,
          });

          if (result.isValid) {
            await processCataloging(req, body, reply, 'verify');
          }

          return reply.send(result);
        } catch (err) {
          const network = body?.paymentRequirements?.network ?? 'unknown';
          const scheme = body?.paymentRequirements?.scheme ?? 'unknown';
          console.error(
            `[/verify] Exception: route=/verify network=${network} scheme=${scheme} ` +
              `error=${describeThrown(err)} ` +
              `stack=${err instanceof Error ? err.stack : 'no stack'}`,
          );

          let invalidReason = 'facilitator_error';
          if (err?.code === 'REQUEST_TIMEOUT') {
            invalidReason = 'request_timeout';
          } else if (err?.code === 'RPC_BREAKER_OPEN') {
            invalidReason = 'soroban_rpc_unreachable';
          } else if (err?.message?.includes('unregistered')) {
            invalidReason = 'unsupported_scheme_network';
          }

          if (req.span) {
            req.span.outcome = 'error';
            req.span.reason = invalidReason;
          }

          if (invalidReason !== 'facilitator_error') {
            audit('rpc_unreachable', {
              actor: req.keyId ?? `ip:${req.ip}`,
              op: 'verify',
              reason: invalidReason,
            });
          }

          return reply.send({
            isValid: false,
            invalidReason,
            invalidMessage: describeThrown(err),
          });
        }
      });
    },
  );

  /**
   * POST /settle — settle a verified payment. This is the money-moving route,
   * and the sequence below is part of its contract rather than an
   * implementation detail:
   *
   *   1. the body is validated first (readPaymentBody), then the rate-limit check
   *      runs against the settle bucket — note this is the reverse of /verify,
   *      where the limiter gate is checked before the body is even shaped;
   *   2. the settlement record is consulted next: a repeat of a *settled* key
   *      replays the recorded response, and a *failed* key is only re-attempted
   *      when its error_reason is retryable — a non-retryable failure stays
   *      failed instead of letting a caller burn fees retrying it;
   *   3. the request is recorded as 'submitted' BEFORE the scheme is called, so
   *      a crash mid-flight leaves a traceable record instead of silence;
   *   4. an idempotency-store replay short-circuits the scheme call entirely —
   *      the key is the caller's when supplied and derived from the body
   *      otherwise;
   *   5. a distributed lock serialises concurrent settlement of the same payment
   *      across pods (#116): the lock key is the payment, so unrelated payments
   *      never contend;
   *   6. the scheme call, the terminal state transition and the webhook enqueue
   *      share one transaction where the store supports it (settleAndEnqueue);
   *      where it does not, the event is handed to the dispatcher afterwards;
   *   7. a timeout is reported as `submitted_outcome_unknown` when the request
   *      had already reached the network, and `request_timeout` when it had not,
   *      because only the caller can decide whether to reconcile or retry.
   */
  app.post(
    '/settle',
    {
      onRequest: cors('authenticated'),
      preHandler: requireApiKey,
      schema: { body: PAYMENT_BODY_SCHEMA },
      attachValidation: true,
    },
    async (req, reply) => {
      return withRequestSpan(`HTTP ${req.method} /settle`, req, reply, async () => {
        const body = readPaymentBody(req, reply, config, 'settle');
        if (!body) return reply;
        const network = body.paymentRequirements.network;
        const signer = signers[network] ?? null;
        if (req.span) {
          req.span.network = network;
          req.span.scheme = body.paymentRequirements.scheme;
        }

        const checkSettle = await rateLimiter.checkSettle(req, network);
        if (!checkSettle.allowed)
          return rejectRateLimited(req, reply, '/settle', checkSettle, audit);

        try {
          validateIdempotencyKey(req.headers['idempotency-key']);
        } catch (err) {
          if (err instanceof InvalidIdempotencyKeyError) {
            if (req.span) {
              req.span.outcome = 'rejected';
              req.span.reason = err.code;
            }
            return reply.code(400).send({
              success: false,
              errorReason: err.code,
              errorMessage: err.message,
            });
          }
          throw err;
        }

        const idempotencyKey = settlementStore.deriveIdempotencyKey(req);
        // Tenant-safe store key: keyed callers scope the idempotency namespace
        // by their API key so one caller cannot read another caller's settled
        // response. Open-mode callers (req.keyId === undefined) keep the
        // byte-identical derivation so single-process dedup is unchanged.
        const storeKey = req.keyId ? `${req.keyId}:${idempotencyKey}` : idempotencyKey;
        const existingRecord = await settlementStore.get(storeKey);

        if (existingRecord) {
          // A record whose key_id is set and differs from this caller must not
          // be replayed, mirroring the status-read scoping at
          // GET /settlements/:idempotencyKey (src/app.js:845-847).
          const ownedByThisCaller =
            !existingRecord.key_id ||
            !req.keyId ||
            existingRecord.key_id.toUpperCase() === req.keyId.toUpperCase();
          // An Idempotency-Key is caller-chosen, so it is only a valid retry of
          // the SAME request if the payment terms actually match. A field that
          // was never recorded on the existing record (null) is not compared,
          // since there is nothing to contradict.
          const incoming = body.paymentRequirements ?? {};
          const termsMatch =
            (existingRecord.pay_to == null || existingRecord.pay_to === incoming.payTo) &&
            (existingRecord.asset == null || existingRecord.asset === incoming.asset) &&
            (existingRecord.amount == null || existingRecord.amount === incoming.maxAmountRequired);
          if (ownedByThisCaller && !termsMatch) {
            const limited = handleRateLimit(reply, checkSettle);
            if (limited) return limited;
            return reply.code(409).send({
              success: false,
              errorReason: 'idempotency_key_reused_with_different_payment',
              errorMessage:
                'this Idempotency-Key was already used to settle a payment with a different payTo, asset, or amount',
            });
          }
          if (ownedByThisCaller) {
            if (existingRecord.state === 'settled') {
              const limited = handleRateLimit(reply, checkSettle);
              if (limited) return limited;
              if (existingRecord.response) {
                const respPayload =
                  typeof existingRecord.response === 'string'
                    ? JSON.parse(existingRecord.response)
                    : existingRecord.response;
                return reply.send(respPayload);
              }
              return reply.send({
                success: true,
                transaction: existingRecord.tx_hash,
                network: existingRecord.network,
                payer: existingRecord.payer,
              });
            }
            if (existingRecord.state === 'submitted' || existingRecord.state === 'unknown') {
              const limited = handleRateLimit(reply, checkSettle);
              if (limited) return limited;
              return reply.send({
                success: false,
                errorReason: 'submitted_outcome_unknown',
                errorMessage:
                  existingRecord.error_message || 'settlement in progress or outcome unknown',
                transaction: existingRecord.tx_hash || '',
                network: existingRecord.network,
              });
            }
            if (existingRecord.state === 'failed') {
              const RETRYABLE = new Set([
                'rate_limited',
                'catalog_rate_limited',
                'soroban_rpc_unreachable',
                'lock_timeout',
                'request_timeout',
              ]);
              if (!RETRYABLE.has(existingRecord.error_reason)) {
                const limited = handleRateLimit(reply, checkSettle);
                if (limited) return limited;
                if (existingRecord.response) {
                  const respPayload =
                    typeof existingRecord.response === 'string'
                      ? JSON.parse(existingRecord.response)
                      : existingRecord.response;
                  return reply.send(respPayload);
                }
                return reply.send({
                  success: false,
                  errorReason: existingRecord.error_reason,
                  errorMessage: existingRecord.error_message,
                  transaction: existingRecord.tx_hash || '',
                  network: existingRecord.network,
                });
              }
            }
          }
        }

        await settlementStore.save({
          idempotency_key: storeKey,
          network: body.paymentRequirements.network,
          scheme: body.paymentRequirements.scheme,
          payer: body.paymentPayload?.payer ?? null,
          pay_to: body.paymentRequirements.payTo,
          asset: body.paymentRequirements.asset,
          amount: body.paymentRequirements.maxAmountRequired,
          state: 'submitted',
          key_id: req.keyId ?? null,
        });

        const idemReq = {
          get: name => req.headers[name.toLowerCase()],
          body: req.body,
          keyId: req.keyId ?? null,
        };
        const replay = idempotency ? await idempotency.begin(idempotency.keyFor(idemReq)) : null;
        if (replay?.replayed) {
          const limited = handleRateLimit(reply, checkSettle);
          if (limited) return limited;
          reply.header('Idempotency-Replay', 'true');
          return reply.code(replay.statusCode).send(replay.response);
        }
        if (replay?.conflict) {
          const limited = handleRateLimit(reply, checkSettle);
          if (limited) return limited;
          reply.header('Idempotency-Replay', 'false');
          return reply.code(409).send({
            success: false,
            errorReason: 'idempotency_conflict',
            errorMessage: 'a request with this Idempotency-Key is already in flight',
          });
        }

        const lockKey = distributedLock ? lockKeyFor(body.paymentPayload) : null;

        try {
          const settleOnce = async () => {
            if (signer) metrics.setSignerInflight({ network, signer, value: 1 });
            try {
              const result = await tracedSchemeCall(
                'settle',
                body.paymentRequirements.network,
                () => facilitator.settle(body.paymentPayload, body.paymentRequirements),
                { 'tenant.id': req.keyId ?? 'open' },
              );

              const sponsoredFee = result.success
                ? (config.perNetwork?.[network]?.maxTransactionFeeStroops ?? 50000)
                : 0;
              const actualFee = result.success ? result.transactionFeeStroops || 0 : 0;
              const recorded = await rateLimiter.recordSettle(req, sponsoredFee);
              if (req.span) {
                req.span.settleOutcome = result.success ? 'settled' : 'failed';
                req.span.outcome = result.success ? 'ok' : 'rejected';
                req.span.reason = result.success
                  ? 'none'
                  : (result.errorReason ?? 'settlement_failed');
                req.span.txHash = result.transaction || null;
                req.span.feeStroops = actualFee;
              }

              const limited = handleRateLimit(reply, recorded, checkSettle);
              if (limited) return limited;

              if (result.success) {
                const event = webhooks
                  ? {
                      type: 'settlement.completed',
                      transaction: result.transaction,
                      network: result.network,
                      payer: result.payer,
                      payTo: body.paymentRequirements.payTo,
                      amount: body.paymentRequirements.maxAmountRequired,
                      asset: body.paymentRequirements.asset,
                    }
                  : null;

                const enqueued = await settlementStore.settleAndEnqueue(
                  storeKey,
                  { tx_hash: result.transaction, response: result },
                  event,
                );

                await processCataloging(req, body, reply, 'settle');

                // Best effort, like the side effects below: a failed record never touches the settlement.
                const pactRow = exactPactRecord(body.paymentRequirements, result);
                if (pactRow) {
                  try {
                    await exactPacts.record(pactRow);
                  } catch (err) {
                    console.error(
                      `[/settle] Pactwright pact ${pactRow.pactId.slice(0, 8)} not recorded: ${describeThrown(err)}`,
                    );
                  }
                }

                // These are best-effort side effects on an already-settled,
                // already-persisted transaction (#344): if the webhook enqueue
                // or idempotency write throws, the settlement itself must
                // still be reported as successful to the caller rather than
                // falling into the outer catch, which would otherwise
                // overwrite the durable 'settled' record with 'failed' and
                // tell the caller their payment failed after funds moved.
                if (
                  !enqueued.atomicallyEnqueued &&
                  enqueued.event &&
                  webhooks &&
                  typeof webhooks.enqueue === 'function'
                ) {
                  try {
                    webhooks.enqueue(enqueued.event);
                  } catch (err) {
                    console.error(
                      `[/settle] webhook enqueue failed for ${idempotencyKey}: ${describeThrown(err)}`,
                    );
                  }
                }

                if (idempotency && replay) {
                  try {
                    await idempotency.complete(replay.key, 200, result);
                  } catch (err) {
                    console.error(
                      `[/settle] idempotency.complete failed for ${idempotencyKey}: ${describeThrown(err)}`,
                    );
                  }
                }

                audit('settlement', {
                  actor: req.keyId ?? `ip:${req.ip}`,
                  outcome: result.success ? 'settled' : 'failed',
                  transaction: result.transaction || null,
                  network: result.network ?? body.paymentRequirements.network,
                  fee_stroops: actualFee,
                  error_reason: result.errorReason ?? null,
                });
                return result;
              }

              await settlementStore.updateState(storeKey, 'failed', {
                tx_hash: result.transaction || null,
                error_reason: result.errorReason || 'facilitator_error',
                error_message: result.errorMessage || null,
                response: result,
              });

              if (idempotency && replay) {
                try {
                  await idempotency.complete(replay.key, 200, result);
                } catch (err) {
                  console.error(
                    `[/settle] idempotency.complete failed for ${idempotencyKey}: ${describeThrown(err)}`,
                  );
                }
              }

              audit('settlement', {
                actor: req.keyId ?? `ip:${req.ip}`,
                outcome: result.success ? 'settled' : 'failed',
                transaction: result.transaction || null,
                network: result.network ?? body.paymentRequirements.network,
                fee_stroops: actualFee,
                error_reason: result.errorReason ?? null,
              });
              return result;
            } finally {
              if (signer) metrics.setSignerInflight({ network, signer, value: 0 });
            }
          };
          const result = await withRequestTimeout(
            () => (distributedLock ? distributedLock.withLock(lockKey, settleOnce) : settleOnce()),
            {
              timeoutMs: config.requestTimeoutMs ?? 30_000,
              onTimeout: () => {
                const isSubmitted = requestState.getStore()?.submitted === true;
                const err = new Error(
                  isSubmitted
                    ? 'settlement submitted to network but timed out waiting for confirmation'
                    : 'request timeout',
                );
                err.code = isSubmitted ? 'SUBMITTED_OUTCOME_UNKNOWN' : 'REQUEST_TIMEOUT';
                return err;
              },
            },
          );
          return reply.send(result);
        } catch (err) {
          const network = body?.paymentRequirements?.network ?? 'unknown';
          const scheme = body?.paymentRequirements?.scheme ?? 'unknown';
          console.error(
            `[/settle] Exception: route=/settle network=${network} scheme=${scheme} ` +
              `error=${describeThrown(err)} ` +
              `stack=${err instanceof Error ? err.stack : 'no stack'}`,
          );

          let errorReason = 'facilitator_error';
          if (err?.code === 'SUBMITTED_OUTCOME_UNKNOWN') {
            errorReason = 'submitted_outcome_unknown';
          } else if (err?.code === 'REQUEST_TIMEOUT') {
            errorReason =
              requestState.getStore()?.submitted === true
                ? 'submitted_outcome_unknown'
                : 'request_timeout';
          } else if (err instanceof Error && err.name === 'LockAcquireTimeoutError') {
            errorReason = 'lock_timeout';
          } else if (err?.code === 'RPC_BREAKER_OPEN') {
            errorReason = 'soroban_rpc_unreachable';
            audit('rpc_unreachable', { actor: req.keyId ?? `ip:${req.ip}`, op: 'settle' });
          } else if (err?.message?.includes('unregistered')) {
            errorReason = 'unsupported_scheme_network';
          }
          if (req.span) {
            req.span.outcome = 'error';
            req.span.reason = errorReason;
            req.span.settleOutcome = 'failed';
          }

          let transaction = '';
          if (
            body.paymentPayload?.transaction &&
            typeof body.paymentPayload.transaction === 'string'
          ) {
            transaction = body.paymentPayload.transaction;
          }
          // Release our claim only when we know no transaction was submitted:
          // a retry must be able to try again after a pre-submission failure,
          // while an outcome-unknown claim stays held until completion.
          if (
            replay &&
            !replay.replayed &&
            !replay.conflict &&
            errorReason !== 'submitted_outcome_unknown'
          ) {
            await Promise.resolve(idempotency?.fail?.(replay.key)).catch(() => {});
          }

          const targetState = errorReason === 'submitted_outcome_unknown' ? 'unknown' : 'failed';
          await settlementStore.updateState(storeKey, targetState, {
            tx_hash: transaction,
            error_reason: errorReason,
            error_message: describeThrown(err),
          });
          return reply.send({
            success: false,
            errorReason,
            errorMessage: describeThrown(err),
            transaction,
            network: req.body?.paymentRequirements?.network ?? '',
          });
        }
      });
    },
  );

  // ---------------------------------------------------------------------------
  // Settlement Status and Audit Read Routes
  // ---------------------------------------------------------------------------

  app.get(
    '/settlements/:idempotencyKey',
    {
      onRequest: cors('authenticated'),
      preHandler: requireApiKey,
    },
    async (req, reply) => {
      const { idempotencyKey } = req.params;
      // Tenant-safe lookup key mirrors the write-side derivation so a caller
      // reads only their own records under the same key they settled with.
      const lookupKey = req.keyId ? `${req.keyId}:${idempotencyKey}` : idempotencyKey;
      const record =
        typeof settlementStore.getConsistent === 'function'
          ? await settlementStore.getConsistent(lookupKey)
          : await settlementStore.get(lookupKey);
      if (!record) {
        return reply.code(404).send({ error: 'not_found', message: 'Settlement record not found' });
      }

      if (req.keyId && record.key_id && record.key_id.toUpperCase() !== req.keyId) {
        return reply.code(404).send({ error: 'not_found', message: 'Settlement record not found' });
      }

      return reply.send({ ok: true, settlement: record });
    },
  );

  app.get(
    '/settlements/:idempotencyKey/events',
    {
      onRequest: cors('authenticated'),
      preHandler: requireApiKey,
    },
    async (req, reply) => {
      const { idempotencyKey } = req.params;
      // Tenant-safe lookup key mirrors the write-side derivation.
      const lookupKey = req.keyId ? `${req.keyId}:${idempotencyKey}` : idempotencyKey;
      const record = await settlementStore.get(lookupKey);
      if (!record) {
        return reply.code(404).send({ error: 'not_found', message: 'Settlement record not found' });
      }

      if (req.keyId && record.key_id && record.key_id.toUpperCase() !== req.keyId) {
        return reply.code(404).send({ error: 'not_found', message: 'Settlement record not found' });
      }

      const events = await settlementStore.getEventLog(lookupKey);
      return reply.send({ ok: true, idempotencyKey, events });
    },
  );

  // ---------------------------------------------------------------------------
  // Discovery Routes
  // ---------------------------------------------------------------------------

  app.post(
    '/discovery/resources',
    {
      onRequest: cors('authenticated'),
      preHandler: requireApiKey,
      schema: { body: PAYMENT_BODY_SCHEMA },
      attachValidation: true,
    },
    async (req, reply) => {
      const body = readDiscoveryBody(req, reply, config);
      if (!body) return reply;

      const checkCatalog = await rateLimiter.checkCatalog(req);
      if (!checkCatalog.allowed)
        return rejectRateLimited(req, reply, '/discovery/resources', checkCatalog, audit);

      const validation = validateForCatalog(body.paymentPayload, body.paymentRequirements);
      if (validation.hardDrop) {
        return reply.code(400).send({ error: 'invalid_resource', reason: validation.reason });
      }

      const recorded = await rateLimiter.recordCatalog(req);
      const limited = handleRateLimit(reply, recorded, checkCatalog);
      if (limited) return limited;

      try {
        const existing = await catalog.getResource?.(
          validation.resource.url,
          validation.resource.toolName ?? null,
        );
        const entry = await catalog.upsertResource(validation.resource, 'manual');
        // Announce the write so peer replicas drop their cached searches (#392).
        // The local replica is already correct — the write bumped the version
        // that keys the cache — but without this broadcast the other replicas
        // would keep serving the previous generation until their TTL expires.
        await catalog.searchCache?.invalidate({ reason: 'cataloging:manual' });
        audit('catalog_write', {
          actor: req.keyId ?? `ip:${req.ip}`,
          source: 'manual',
          url: validation.resource.url,
          tool_name: validation.resource.toolName ?? null,
          overwritten: Boolean(existing),
        });
        return reply.send({
          ok: true,
          resource: entry,
          softDrops: validation.softDrops,
          // Reported separately from softDrops (#219) so a caller can tell a
          // field that was discarded from one that was kept but shortened.
          truncations: validation.truncations,
        });
      } catch (err) {
        console.error(`[Catalog] manual upsert error: ${err.message}`);
        const code = err && err.code ? err.code : 'catalog_error';
        return reply.code(400).send({ error: 'catalog_error', reason: code });
      }
    },
  );

  /**
   * Single-resource read (#222).
   *
   * `getResource` has been on the `CatalogStore` interface all along, but the
   * only callers were tests and the overwrite check inside the two write paths:
   * a client could list and search the catalog but could not ask about one
   * listing it already knew the URL of without paging through results looking
   * for it. That is the read half of the removal route below.
   *
   * Addressed by (url, toolName) rather than an opaque id, because that pair is
   * the catalog's actual key — the same one `POST` and `DELETE` address.
   */
  // Pactwright exact-refund pacts, oldest first, for indexers (ADR-026). Public: the payments are
  // on-chain, and the condition is what the seller published in its own 402.
  app.get('/pactwright/exact-pacts', { onRequest: cors('public') }, async (req, reply) => {
    const page = pageQuery(req.query ?? {});
    if (page.error) return reply.code(400).send({ error: 'invalid_query', message: page.error });
    let items;
    try {
      items = await exactPacts.list(page);
    } catch (err) {
      console.error(`[/pactwright/exact-pacts] ${describeThrown(err)}`);
      return reply
        .code(503)
        .send({ error: 'store_unavailable', message: 'the pact record could not be read' });
    }
    const next = items.length === page.limit ? items[items.length - 1].cursor : null;
    return reply.send({ items, next });
  });

  app.get('/discovery/resource', { onRequest: cors('public') }, async (req, reply) => {
    annotateSpan({ 'tenant.id': req.keyId ?? 'open', 'http.route': '/discovery/resource' });
    const checkCatalogRead = await rateLimiter.checkCatalogRead(req);
    if (!checkCatalogRead.allowed)
      return rejectRateLimited(req, reply, '/discovery/resource', checkCatalogRead, audit);

    const url = req.query.url;
    if (!url) {
      return reply.code(400).send({ error: 'invalid_request', reason: 'url is required' });
    }
    const toolName = req.query.toolName ?? null;

    try {
      const entry = await catalog.getResource?.(url, toolName);
      const recorded = await rateLimiter.recordCatalogRead(req);
      const limited = handleRateLimit(reply, recorded, checkCatalogRead);
      if (limited) return limited;

      if (!entry) {
        // Deliberately before applyDiscoveryCache: caching headers on a 404
        // would let a proxy serve "this listing does not exist" for the whole
        // max-age after the seller registers it.
        return reply.code(404).send({ error: 'not_found', reason: 'resource_not_found' });
      }

      const cache = applyDiscoveryCache(req, reply, catalog, config.discoveryCache, {
        url,
        toolName,
      });
      if (cache.notModified) return reply.code(304).send();

      return reply.send({ x402Version: 2, resource: entry });
    } catch (err) {
      console.error(`[Discovery] getResource error: ${err.message}`);
      return reply.code(500).send({ error: 'internal_error', reason: 'internal_error' });
    }
  });

  /**
   * Remove a listing (#221).
   *
   * There was no way to take a resource out of the catalog: `pruneExpired` only
   * ever hid verify-created provisional entries, and only until the next verify
   * re-registered them. A seller who published a wrong URL, or an operator who
   * needed to pull a listing, had no route — the catalog was append-only in
   * practice.
   *
   * Authenticated, and deletion is not scoped to the caller's own payTo:
   * nothing in this service maps an API key to a `payTo` (there is no such
   * binding to check), so pretending to enforce ownership here would be a
   * check that always passes. Any valid key may delete any listing; the audit
   * event records who did.
   */
  app.delete(
    '/discovery/resource',
    { onRequest: cors('authenticated'), preHandler: requireApiKey },
    async (req, reply) => {
      annotateSpan({ 'tenant.id': req.keyId ?? 'open', 'http.route': '/discovery/resource' });
      const checkCatalog = await rateLimiter.checkCatalog(req);
      if (!checkCatalog.allowed)
        return rejectRateLimited(req, reply, '/discovery/resource', checkCatalog, audit);

      const url = req.query.url;
      if (!url) {
        return reply.code(400).send({ error: 'invalid_request', reason: 'url is required' });
      }
      const toolName = req.query.toolName ?? null;

      const recorded = await rateLimiter.recordCatalog(req);
      const limited = handleRateLimit(reply, recorded, checkCatalog);
      if (limited) return limited;

      try {
        const { removed, resource } = await catalog.deleteResource(url, toolName);
        if (!removed) {
          return reply.code(404).send({ error: 'not_found', reason: 'resource_not_found' });
        }
        // Same broadcast as a write (#392): peers must drop the listing from
        // their cached searches rather than serving it until their TTL expires.
        await catalog.searchCache?.invalidate({ reason: 'cataloging:delete' });
        audit('catalog_delete', {
          actor: req.keyId ?? `ip:${req.ip}`,
          url: resource.url,
          tool_name: resource.toolName ?? null,
        });
        return reply.send({
          ok: true,
          removed: { url: resource.url, toolName: resource.toolName ?? null },
        });
      } catch (err) {
        console.error(`[Catalog] delete error: ${err.message}`);
        const code = err && err.code ? err.code : 'catalog_error';
        return reply.code(500).send({ error: 'catalog_error', reason: code });
      }
    },
  );

  /**
   * Bounds a catalog read by the same per-request budget /verify and /settle
   * use (#671). A store that hangs used to hold the socket past
   * REQUEST_TIMEOUT_MS; the read now rejects and the handler answers
   * internal_error. The code is deliberately not SUBMITTED_OUTCOME_UNKNOWN:
   * a read submits nothing whose outcome could be unknown.
   */
  const readWithDeadline = operation => {
    const timeoutMs = config.requestTimeoutMs ?? 30_000;
    return withRequestTimeout(operation, {
      timeoutMs,
      onTimeout: () => {
        const err = new Error(`catalog read timed out after ${timeoutMs}ms`);
        err.code = 'CATALOG_TIMEOUT';
        return err;
      },
    });
  };

  app.get('/discovery/resources', { onRequest: cors('public') }, async (req, reply) => {
    annotateSpan({ 'tenant.id': req.keyId ?? 'open', 'http.route': '/discovery/resources' });
    const checkCatalogRead = await rateLimiter.checkCatalogRead(req);
    if (!checkCatalogRead.allowed)
      return rejectRateLimited(req, reply, '/discovery/resources', checkCatalogRead, audit);

    let extensions;
    if (req.query.extensions) {
      extensions = Array.isArray(req.query.extensions)
        ? req.query.extensions
        : req.query.extensions.split(',');
    }

    let parsedLimit = parseInt(req.query.limit, 10);
    if (isNaN(parsedLimit)) parsedLimit = 20;
    const clampedLimit = Math.min(Math.max(1, parsedLimit), 100);

    let parsedOffset = parseInt(req.query.offset, 10);
    if (isNaN(parsedOffset)) parsedOffset = 0;
    const clampedOffset = Math.max(0, parsedOffset);

    const params = {
      type: req.query.type,
      payTo: req.query.payTo,
      scheme: req.query.scheme,
      network: req.query.network,
      extensions,
      limit: clampedLimit,
      offset: clampedOffset,
    };

    const cache = applyDiscoveryCache(req, reply, catalog, config.discoveryCache, params);
    if (cache.notModified) return reply.code(304).send();

    try {
      const result = await readWithDeadline(() => catalog.listResources(params));
      const recorded = await rateLimiter.recordCatalogRead(req);
      const limited = handleRateLimit(reply, recorded, checkCatalogRead);
      if (limited) return limited;

      return reply.send({
        x402Version: 2,
        items: result.items,
        pagination: {
          limit: clampedLimit,
          offset: clampedOffset,
          total: result.total,
        },
      });
    } catch (err) {
      // One line per failed read, naming the route (#671). A budget timeout is
      // called out as such, but the caller sees the same internal_error shape
      // the store-failure path has always returned.
      const outcome = err?.code === 'CATALOG_TIMEOUT' ? 'timeout' : 'error';
      console.error(`[Discovery] /discovery/resources read ${outcome}: ${describeThrown(err)}`);
      return reply.code(500).send({ error: 'internal_error', reason: 'internal_error' });
    }
  });

  app.get('/discovery/search', { onRequest: cors('public') }, async (req, reply) => {
    annotateSpan({ 'tenant.id': req.keyId ?? 'open', 'http.route': '/discovery/search' });
    const checkCatalogRead = await rateLimiter.checkCatalogRead(req);
    if (!checkCatalogRead.allowed)
      return rejectRateLimited(req, reply, '/discovery/search', checkCatalogRead, audit);

    if (!req.query.query) {
      return reply.code(400).send({ error: 'invalid_request', reason: 'query is required' });
    }

    let extensions;
    if (req.query.extensions) {
      extensions = Array.isArray(req.query.extensions)
        ? req.query.extensions
        : req.query.extensions.split(',');
    }

    let parsedLimit = parseInt(req.query.limit, 10);
    if (isNaN(parsedLimit)) parsedLimit = 20;
    const clampedLimit = Math.min(Math.max(1, parsedLimit), 100);

    const params = {
      query: req.query.query,
      type: req.query.type,
      payTo: req.query.payTo,
      scheme: req.query.scheme,
      network: req.query.network,
      extensions,
      limit: clampedLimit,
      cursor: req.query.cursor,
    };

    const cache = applyDiscoveryCache(req, reply, catalog, config.discoveryCache, params);
    if (cache.notModified) return reply.code(304).send();

    try {
      const result = await readWithDeadline(() => catalog.search(params));
      const recorded = await rateLimiter.recordCatalogRead(req);
      const limited = handleRateLimit(reply, recorded, checkCatalogRead);
      if (limited) return limited;

      return reply.send({
        x402Version: 2,
        resources: result.resources,
        partialResults: result.partialResults,
        pagination: result.pagination,
      });
    } catch (err) {
      const outcome = err?.code === 'CATALOG_TIMEOUT' ? 'timeout' : 'error';
      console.error(`[Discovery] /discovery/search read ${outcome}: ${describeThrown(err)}`);
      return reply.code(500).send({ error: 'internal_error', reason: 'internal_error' });
    }
  });

  // ---------------------------------------------------------------------------
  // DLQ and Preflight Routes
  // ---------------------------------------------------------------------------

  if (dlq) {
    registerDlqRoutes(app, {
      dlq: dlq.store,
      publish: dlq.publish,
      requireApiKeyStrict,
      cors,
      preflight,
      audit,
      retryOptions: dlq.retryOptions,
    });
  }

  app.options('/supported', { onRequest: cors('public') }, preflight('public'));
  app.options('/discovery/search', { onRequest: cors('public') }, preflight('public'));
  app.options(
    '/discovery/resource',
    { onRequest: cors('authenticated') },
    // The only route that answers both a public GET and an authenticated
    // DELETE. A simple GET never preflights, so the OPTIONS route exists for
    // the DELETE — and it takes the authenticated policy, exactly as
    // /discovery/resources does for its authenticated POST: never default-open
    // anything a caller can reach with a key. The class default `POST, OPTIONS`
    // would still under-advertise, hence the explicit verb list (#221).
    preflight('authenticated', 'GET, DELETE, OPTIONS'),
  );
  app.options(
    '/discovery/resources',
    { onRequest: cors('authenticated') },
    preflight('authenticated'),
  );
  app.options('/verify', { onRequest: cors('authenticated') }, preflight('authenticated'));
  app.options('/settle', { onRequest: cors('authenticated') }, preflight('authenticated'));
  // The authenticated GET routes: every call carries Authorization, so a
  // browser preflights each of them — and without these routes the preflight
  // fell through to the 404 handler, handing the caller `route_not_found`
  // instead of a CORS verdict. The verb list is explicit because the class
  // default (`POST, OPTIONS`) would advertise a method these routes do not
  // serve.
  app.options(
    '/usage',
    { onRequest: cors('authenticated') },
    preflight('authenticated', 'GET, OPTIONS'),
  );
  app.options(
    '/settlements/:idempotencyKey',
    { onRequest: cors('authenticated') },
    preflight('authenticated', 'GET, OPTIONS'),
  );
  app.options(
    '/settlements/:idempotencyKey/events',
    { onRequest: cors('authenticated') },
    preflight('authenticated', 'GET, OPTIONS'),
  );

  app.options('/*', { onRequest: cors('public') }, (_req, reply) => {
    reply.code(404).send({ error: 'not_found', reason: 'route_not_found' });
  });

  // ---------------------------------------------------------------------------
  // 404 and Error Handlers
  // ---------------------------------------------------------------------------

  app.setNotFoundHandler((_req, reply) => {
    reply.code(404).send({ error: 'not_found', reason: 'route_not_found' });
  });

  app.setErrorHandler((err, req, reply) => {
    console.error(`[Error] ${err?.type ?? err?.code ?? err?.name ?? 'Error'}: ${err?.message}`);

    // A thrown error's `statusCode` is only a hint, never a fact (#660).
    // Propagation used to trust any integer, so a claim of 200 produced an
    // error body under HTTP 200 and a claim of 999 or 42 produced a status no
    // HTTP client accepts. Honour a client-visible 4xx/5xx only; anything else
    // (200, 999, 42, a non-integer) falls back to 500. The transport errors
    // below still override this, since their codes are ours, not a thrower's.
    const claimedStatus = err?.statusCode;
    const statusInRange =
      Number.isInteger(claimedStatus) && claimedStatus >= 400 && claimedStatus <= 599;
    let status = statusInRange ? claimedStatus : 500;
    let code = 'internal_error';

    if (err?.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err?.code === 'FST_ERR_CTP_INVALID_JSON') {
      status = 400;
      code = 'malformed_json';
    } else if (err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      code = 'payload_too_large';
    } else if (err?.code === 'settlement_store_unavailable' && status === 503) {
      // The settlement store's own outage (#892): name it, so a client can
      // tell a retryable dependency failure from an internal error. Only with
      // the 503 the store error carries; the status itself is untouched.
      code = 'settlement_store_unavailable';
    }

    const path = req.routeOptions?.url ?? req.raw.url?.split('?')[0];

    if (path === '/verify') {
      return reply.code(status).send({
        isValid: false,
        invalidReason: code,
        invalidMessage: describeThrown(err),
      });
    }
    if (path === '/settle') {
      return reply.code(status).send({
        success: false,
        errorReason: code,
        errorMessage: describeThrown(err),
        transaction: '',
        network: req.body?.paymentRequirements?.network,
      });
    }
    return reply.code(status).send({ error: code, reason: code });
  });

  return app;
}
