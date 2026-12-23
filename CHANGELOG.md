# Changelog

All notable changes to this project are documented in this file. An integrator
should be able to read what changed between two commits here rather than
reconstruct it from `git log`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Until 1.0.0, a minor version may contain a wire-observable change — the
`@x402/*` response shapes are the compatibility surface, and
[`docs/CONFORMANCE.md`](docs/CONFORMANCE.md) is where the wire behaviour is
pinned.

## [Unreleased]

### Security

- A Bearer token that fails JWT verification is now refused with `401` and its JWT failure reason is kept in the audit record; it is no longer retried as an API key, so a key list that accepts a token-shaped value cannot authenticate a rejected token (#908).

- A source inside `RATE_LIMIT_ALLOWLIST` now bypasses only the request buckets on `/settle`, not the daily sponsored-fee ceiling. The allowlist is a trusted-source exemption from request rate limits; the fee ceiling is a spend control, so an allowlisted caller is refused with `fee_ceiling_exceeded` once the 24-hour stroop budget is spent (the bypass is still audited as `rate_limit_bypass`).

- The MCP worker wrapper is documented as a timeout/heap limit, not a security sandbox: registered
  handlers retain `process.env` and Node.js capabilities, so only trusted handler code should be used (#915).
- `createJwtVerifier` and `createAuthMiddlewareWithJwt` now require non-empty `issuer` and `audience`
  claims and refuse to start a JWT verifier without them, preventing tokens minted for another issuer
  or audience at the same JWKS from authenticating against payment routes (#914).
- Dependency advisories published since the last `main` build: `npm audit fix` (non-breaking updates in the
  lockfile), and `ws` pinned to `^8.23.1` through `overrides`, which clears the five high advisories that
  reached it through `viem` and `@x402/extensions` (memory exhaustion via unbounded pong responses). No
  package moves a major version. Four moderate advisories remain, below the audit gate.

### Fixed

- `GET /readyz` now reports the lowest signer balance as `networks.<network>.checks.signer_funded.balance_stroops`, across every pool signer and the optional fee-bump account, instead of the first signer's balance. The `signers` array still carries each account's own balance, so the summary names the account closest to the funding floor.

- `pruneExpired` in the in-memory catalog decides which entries are expired from a snapshot and then removes each one only if the same entry still sits at its key, decrementing its payTo count only when it was actually removed. A listing re-created at that key between the decision and the removal (a settlement promoting it, or a delete and re-upsert) is no longer deleted along with its quota, the per-payTo count always matches the listings that exist, and a reader holding a pruned entry keeps a complete object. Nothing is awaited inside the sweep, so it never blocks the payment path (#938).
- `deliverWebhook` now returns `errorCode` on a failed delivery, so a caller can tell a transport failure from a 5xx: the last attempt's error code (`ECONNREFUSED`, `UND_ERR_SOCKET`, read from the error or its `cause`), the sentinel `transport_error` (exported as `TRANSPORT_ERROR_CODE`) when the thrown error has no code, and `null` when the last attempt was answered with a 5xx, which `status` still reports. `delivered`, `status` and the retry count are unchanged. The `publish` error and the Kafka dead-letter record name the code after `transport error` when there is one, for example `(last status transport error (ECONNREFUSED))` (#937).
- The CRDT rate-limit store merges a remote count into a live local window when the two `reset_at` values are within `resetSkewToleranceSec` (default 2 seconds) instead of only on an exact match, so two regions whose clocks differ by a second no longer ignore each other's counts. A window further apart is still never merged, and the shortest limiter window (60 seconds) is far outside the tolerance. The new constructor option rejects anything but a non-negative integer, and `0` restores exact matching (#936).
- `requestSignatures` in the multi-signer engine collects co-signer replies with `Promise.allSettled` instead of `Promise.all`, so an endpoint that throws past its own `try`/`catch` becomes that endpoint's `{ ok: false, error }` result instead of rejecting the whole call and discarding the other endpoints' results. A fetch that rejects with a non-`Error` value (`undefined`, `null`, a string) is now reported with a message instead of rejecting the call. The per-endpoint result shape and the threshold logic are unchanged (#935).

- `executeInSandbox` now rejects with an `McpInputError` when a worker exits with code 0 without posting a result, instead of leaving the tool promise pending forever (#906). A message still settles the promise first, and a normal result still resolves.
- `createSandboxedTool` refuses a function, closure or bound method at wrap time with an `McpInputError` that names the reason: its captured scope and `this` binding cannot cross into the worker. Only a non-empty handler name exported by the registry is supported (#907).
- A new idempotent `shutdownTracing()` export awaits `sdk.shutdown()` so the OTLP exporter flushes the last spans on a graceful stop. The server awaits it after the request drain, and the wait is bounded by the OTLP exporter timeout; disabled tracing resolves immediately (#909).

- `GET /readyz` now reports `rpc_reachable.ok: false` with the configuration message `network <id> has no RPC URL configured` for a configured network without an RPC URL, instead of passing `undefined` to `fetch` and surfacing a raw `TypeError`. No RPC call is made for that network; the testnet package default is unchanged.

- `UnauthorizedError` now accepts an explicit failure code (`missing_auth_header`, `malformed_auth_header`, or `invalid_api_key`, the default) instead of always hardcoding `invalid_api_key`. Existing `(message, context, cause)` call sites still work, so callers constructing the public error class can carry the same reason the HTTP layer reports.

- Process error handlers (`createProcessErrorHandlers`) now return a thenable from an
  async injected `exit`, so an async exit can be awaited instead of having its promise
  dropped, while synchronous exits and the single-event guard behave as before (#921).

- Broadcast detection in `src/rpc-retry.js` now parses the JSON body and requires the top-level `method` to be exactly `sendTransaction`. A non-broadcast method whose params contain the word, or malformed JSON, is no longer treated as a broadcast and no longer bypasses the circuit breaker or marks the request as submitted. Batch arrays have no top-level `method` and are not classified as broadcasts (#922).

- The Vault client now treats HTTP 401 as well as 403 as an expired or denied AppRole token, so a credential read that receives 401 re-authenticates once and retries. Other statuses, including 404 and 5xx, still propagate without an extra login (#920).

- A verified JWT's subject (`sub`, or `azp` when `sub` is absent) is no longer uppercased before it becomes `req.keyId` (#912). Two subjects differing only in case now have separate rate-limit buckets, usage reports and audit actors, and a subject retains the spelling a downstream system knows. API-key ids are still uppercased as issued.

- An empty `req.ip` is now rejected with `client_address_unresolved` instead of being attributed to the socket peer (#943).
- A retired signer generation is kept for the whole grace window, boundary included (#944).
- A readiness probe that was in flight during `invalidate()` no longer re-caches its snapshot (#945).

- A JWT that lacks a required scope is now signalled with a typed `MissingScopeError`, and the auth hook branches on the class instead of on the start of the error message. An unrelated error whose message began with `missing_required_scope` was reported as `insufficient_scope`; it is now `invalid_token`. The response for a missing scope is unchanged (#911).
- JWT scope extraction now accepts either arrays or space-separated strings in both `scp` and `scope` claims, retaining `scp` precedence when both are present (#1033).

- `backoffMsForAttempt` now throws a `RangeError` for attempt 0 or any other non-positive-integer attempt instead of returning `NaN` (#926).
- The CRDT rate-limit store now rejects a zero, negative or non-finite increment amount with a `RangeError` (#925).
- Multi-signer `addSignature` now refuses a second, different signature from the same signer instead of silently replacing the first; repeating the same signature is still accepted. A late co-signer reply for an expired envelope is no longer recorded on a new envelope that reuses its id (#924).
- `X-Forwarded-For` entries that are not IP addresses, and everything left of them, are now ignored, so junk can no longer become `req.ip` or a rate-limit key (#923).

- `redact()` now trims key names before the sensitive-name check, so a headers object
  carrying `'authorization '` (trailing whitespace) is redacted instead of logged verbatim (#951).
- Invalid `LOG_LEVEL` values are now surfaced via `parseLogLevelReport()` and a startup warning
  while the `info` fallback remains unchanged. The warning redacts secret-shaped values, and an
  inherited property name such as `constructor` or `__proto__` is treated as invalid (#952).
- The signer gauge (`x402_signer_active`) now decrements when `KeyManager._purgeRetired` removes
  a retired generation, so it tracks the live signer count instead of growing forever (#953).
- Discovery registration bodies are validated with `validateDiscoveryBody`, so a valid body
  without `paymentRequirements` is accepted while a missing `paymentPayload` still fails. A
  payload-only body's `paymentPayload.network` is checked against the served networks and stored
  on the catalog resource (#954).

- Readiness now checks all networks, RPC health, and signer accounts concurrently;
  the existing per-RPC timeout bounds the network-check phase regardless of the
  configured network and signer counts (#886).
- Readiness now compares signer balances and funding floors as `BigInt`, and
  reports `balance_stroops` as an exact decimal string instead of a potentially
  rounded number (#887).
- CORS preflights now allow `Idempotency-Key`, so browser clients can use the
  documented `/settle` retry key without the preflight blocking the request (#888).

- Unmatched request spans now use the fixed `'<unmatched>'` value for
  `http.route`, instead of indexing one span dimension per requested path
  (#918).
- Server request spans now record `http.status_code` when the response finishes
  and mark 5xx responses as errors; 4xx responses remain non-error spans (#917).
- Gauge decrements can now go negative, making an unmatched decrement visible;
  each gauge logs its first underflow once (#916).
- Harden the reason-code exports, outbox exhaustion/DLQ boundary, DLQ manual replay
  resolution failures, and projection-worker iteration caps (#955, #956, #957, #958).
- The disk mTLS resolver (`createDiskMtlsResolver`) now rejects any ref containing `..` with `invalid_ref` at the boundary. Before, only a ref that held a path separator as well as `..` was refused, so a bare `..` or `a..b` reached the file read as a file name. The normaliser check inside the read stays as defence in depth (#927).
- The in-process rate-limit store (`MemoryStore`) no longer evicts a bucket whose window is still open (#894). Past its 10,000-bucket target it sorted every bucket by `resetAt` and deleted the earliest whether or not its window had closed, so a caller's live counter, including the 24-hour fee bucket that is the daily spend ceiling, restarted at zero once enough other live buckets existed (the bucket just incremented could be among them). It now drops only buckets whose window has closed, and when every bucket is live the map grows past the target and logs one warning per overflow (no bucket id in it) instead of failing the increment, which the limiter would treat as "count not recorded".
- `assertHttpUrl` (MCP resource URLs and the `generate_payment_uri` prompt) now refuses loopback, link-local, private, carrier-grade-NAT, multicast, reserved and metadata addresses, including IPv4-mapped IPv6 forms and the alternate IPv4 spellings (`2130706433`, `0x7f.1`), plus `localhost`, `.local`/`.internal`/`.localdomain`/`.home.arpa` names and single-label names (#895). Before, only the scheme and the presence of a host were checked, so `http://127.0.0.1:8080/`, `http://169.254.169.254/` and `http://10.0.0.5/` all passed. New `assertResolvesToPublicAddress` resolves a host and refuses it when any answer is blocked, for code that fetches the URL. A catalog entry for a seller on a private or `localhost` address can no longer be looked up by URL through the MCP server.
- A `CORS_ALLOWED_ORIGINS` entry that matches every origin (`.*`, `https://.*`, `http://.*`) is now refused at boot, naming the entry, instead of being reflected with `Access-Control-Allow-Credentials: true` for any site (#896). Each compiled pattern is tested against origins on the reserved `.invalid` TLD that no deployment owns, so the check is on what an entry matches, not how it is spelled. The compiled patterns are logged once at boot. Exact origins and merchant domain patterns keep working, and the credentials header still follows a specific match.
- `GET /readyz` no longer reports the whole instance not ready because one network is down (#897). `ok` is now true when at least one configured network can settle and the database, Redis and rate-limit backend are up, so a testnet RPC outage does not take an instance's pubnet capacity out of service. A network that is not ready stays reported as `networks.<network>.ready: false` and is now also named in a new `degraded_networks` array (empty when none), which is what to alert on for a single network's reachability or funding. The status strings are unchanged; the response is `503` once no network is ready.
- `/metrics` (both the app route and the dedicated listener) now renders metric families sorted by name, so two scrapes of the same process diff cleanly when a metric is registered lazily. Every series is still present and each family keeps its own sample order; only the order of families changes (#949).
- A `sendTransaction` that never left the process is no longer reported as submitted. The request's `submitted` flag was set as soon as the body was recognised, so a refused connection, a DNS failure or a connect timeout still turned a timed-out settle into `submitted_outcome_unknown`. The flag is now set just before each dial and undone only for failures that prove nothing was written; a reset or socket error keeps it, and the retry count and the breaker bypass are unchanged (#933).
- `createDatabaseCredentialManager` returns `isStopped()` so a caller can tell a stopped manager from one that failed: after `stop()`, `getCredentials()` still returns what is cached (`null` if nothing was fetched) and never reaches Vault, and `isStopped()` says why (#932).
- A pending idempotency claim is now taken over when its age equals `pendingTimeoutMs`, not one millisecond later. `_claimExpired` compared with `>`, so a claim at exactly the timeout was still live while the option documents the timeout as the age at which a claim may be taken over; it now uses `>=`. The default timeout is unchanged (#929).
- CRDT rate-limit stores retry database synchronization while degraded and recover
  automatically when connectivity returns. Vault credential refreshes are shared
  across concurrent callers, and failed refreshes no longer return expired leases
  (#720, #721, #722).

### Added

- `GET /pactwright/exact-pacts`: a successful `exact` settlement whose requirement carries a Pactwright
  pact id (`extra.pactwright.pactId`, set by the Pactwright seller) is recorded beside the payer, payee,
  amount and transaction, and listed oldest first for indexers. Recording is best effort and never
  affects the settlement; the facilitator neither validates nor derives the pact id (migration 008).

- The `pact` scheme for Pactwright escrow payments (`src/pact-scheme.js`,
  [`docs/scheme_pact_stellar.md`](docs/scheme_pact_stellar.md)): a buyer-signed
  `pact.open` is verified (configured contract, `seller == payTo`, `cap == amount`,
  frozen condition hash, silence policy, exactly one `buyer → pact` transfer, auth
  tree, unused `pact_id`, seller trustline) and settled with a sponsored fee through
  the existing `/verify` and `/settle`. `POST /pact/submit` sponsors the follow-up
  calls (`record_verdict`, `settle`, `close_meter`, `release`, `extend_pact_ttl`) on
  the configured contract only, under `/settle`'s API keys, rate limits and fee
  budget. Opt in per network with `PACT_CONTRACT_ID` / `PACT_CONTRACT_ID_PUBNET`;
  `PACT_MAX_TX_FEE_STROOPS` (default 250000) covers `open`'s storage rent. Catalog
  listings carry a `pactwright` summary (mode, verifier, silence, refund window,
  float). `exact` is unchanged.
- Dynamic fee estimation from Horizon `/fee_stats`: p50/p90/p99 fee rates cached
  for 5s, a bid chosen from request priority and deadline, and a strict clamp to
  `MAX_TX_FEE_STROOPS`. Stale stats (or the protocol minimum) are used if Horizon
  is unreachable. New `HORIZON_URL` / `HORIZON_URL_PUBNET` settings; estimators
  are exposed as `feeEstimators` from `buildFacilitator` (#426).
- SEP-0007 `web+stellar:pay` URI parser and generator in the SDK
  (`parsePayUri`, `buildPayUri`, `payUriFromRequirements`), with strict
  rejection of malformed or ambiguous URIs and a conformance matrix built on the
  spec's own examples (#424).
- `npm run test:bench`: a resource-budget benchmark recording peak RSS, CPU
  utilization and open sockets, writing a markdown report and a run history, and
  failing on peak RSS above 512 MiB or a duration regression above 20% (#427).
- `npm run bench:signer`: a parameterised single-signer contention model that
  reports the ceiling and knee for a given sequence window and round trip, and
  refuses to report a knee from a sweep that never oversubscribed the signer
  (#203). With its defaults, one signer settles 3.2/sec (192/min) and stops
  scaling at 8 in-flight; past the knee throughput *falls*, because rejected
  submissions cost the same round trip. `docs/OPERATIONS.md` now sizes the
  signer pool against that number instead of alerting on any non-zero
  `x402_signer_inflight`.
- JSON-RPC 2.0 batch requests on the MCP server (stdio and HTTP): members run
  concurrently with isolated failures, responses are matched by id, and batches
  over 25 requests are refused. This replaces the previous blanket `-32600`
  rejection of arrays (#428).
- Seller documentation stating the amount rules the discovery SDK enforces
  (`docs/SELLER.md`): `pricing.amount` is a decimal numeric string or a BigInt
  stroop count, JavaScript numbers are rejected before precision is lost, and
  fractions longer than the 7-decimal `STELLAR_DECIMALS` are truncated rather
  than rounded (#704).

- Optional mTLS client-certificate authentication for outbound webhooks. A
  delivery carrying `mtls.ref` is sent with a client certificate resolved from a
  ref, over a pooled per-credential agent, and still carries the existing HMAC
  signature when a secret is also configured. Credential references — never key
  material — are what travel on the Kafka wire record and in the dead-letter
  store, so rotation no longer requires a redeploy. Unavailable credentials
  degrade to signature-only delivery with a warning, and a receiver whose
  certificate fails verification is not retried (#429).
- Optional two-tier cache for catalog searches, behind `CATALOG_SEARCH_CACHE=1`:
  an in-process LRU in front of a shared Redis entry, with Redis Pub/Sub
  invalidation across replicas. The catalog write version is part of the cache
  key, so a cached search is never stale. Redis being unreachable degrades to
  querying the catalog directly. Adds the `x402_catalog_cache_lookups_total`
  series (#392).
- Semantic discovery over MCP: the `prompts` and `resources` halves of the
  protocol alongside the existing tools. Four `x402://catalog/…` resources expose
  the catalog, a search, one resource, and a per-network summary; three prompt
  templates (`generate_payment_uri`, `query_dispute_status`, `audit_transaction`)
  describe how to build and inspect a payment. Capabilities are advertised only
  when the server can serve them. A new input boundary validates every argument
  against a format — a transaction hash is 64 hex characters, a URL is http(s) —
  and seller-controlled catalog text is stripped of invisible characters and
  emitted inside a labelled data block, so a malicious listing cannot smuggle
  instructions into an agent's context (#391).
- `CHANGELOG.md`, so an integrator can tell what changed between two commits
  (#212).
- `GET /discovery/resource?url=…[&toolName=…]`: the point read behind the
  catalog listing, so a caller who knows a URL does not have to page the whole
  catalog to find it. Public, like the other discovery reads; a `404` carries
  reason `resource_not_found` and, deliberately, no cache headers — a cached
  "does not exist" would outlive the seller's registration (#222).
- `DELETE /discovery/resource?url=…[&toolName=…]`: removes a listing outright.
  The entry, its per-`payTo` accounting and its embedding all go, so a later
  `/verify` re-creates a fresh provisional listing rather than resurrecting the
  old one. Authenticated, metered against the catalog-write bucket, and audited
  as `catalog_delete`. Deletion is not scoped to the caller — nothing maps an
  API key to a `payTo`, so there is no ownership to enforce (#221).
- Per-key API key expiry and revocation (#207). `FACILITATOR_API_KEYS` entries
  may carry a third field, an expiry in epoch seconds (`admin:<secret>:1798761600`);
  `FACILITATOR_REVOKED_API_KEYS` names key ids to refuse. Both are enforced per
  request, not once at boot, and both are reported as distinct reasons
  (`expired_api_key`, `revoked_api_key`) so a withdrawn key is distinguishable
  from a wrong one in the audit trail.
- Tests for both documented CLI entry points, `validate-discovery` and
  `x402-mcp`, driven from the `package.json` `bin` map (#208).
- Secure client-IP resolution behind reverse proxies and CDNs, centralised in
  `src/trust-proxy.js` and wired into `src/app.js` ahead of the IP
  pseudonymiser. Behind Cloudflare, `CF-Connecting-IP` is honored
  automatically when the TCP peer is one of Cloudflare's published anycast
  ranges (the peer check is the trust boundary, so no `TRUST_PROXY` setting
  is required); from any other peer the header is ignored as client-writable
  noise. Behind an AWS ALB, `TRUST_PROXY=1` (or the ALB subnet's CIDR in a
  proxy list) resolves the client address from the rightmost
  `X-Forwarded-For` entry, which is the only entry a trusted proxy vouches
  for.
- Pattern-based CORS origin verification (#414): every `CORS_ALLOWED_ORIGINS`
  entry is compiled once to an anchored regular expression and matched against
  each request's `Origin`, so one entry can allowlist a merchant's whole
  subdomain tree (`https://.*\.merchant\.example`) while an exact origin
  remains valid configuration — as a pattern, so `.` still matches any
  character and a literal host must be written `seller\.example\.com`.
  Anchoring is what stops a pattern being satisfied by a hostname that merely
  contains the merchant's, and a bare domain (`seller.example.com`) is matched
  against dot-aligned suffixes of the origin's host. A matched origin is
  reflected verbatim with `Access-Control-Allow-Credentials: true`; a
  malformed pattern fails at boot naming the entry rather than misbehaving at
  the first cross-origin request. Preflights now advertise exactly
  `Authorization, Content-Type, X-402-Payment` and cache for 24h
  (`Access-Control-Max-Age: 86400`, previously `600`).

### Changed

- **Behaviour change:** numeric environment variables now follow one policy
  (#674). A value that is not plain decimal digits — `60O`, `60s`, `1e2`,
  `12.5`, `-1`, a whitespace-only value — stops the boot with an error naming
  the variable, the raw value and the accepted range; an absent or blank
  variable takes the documented default. Previously `DISCOVERY_CACHE_MAX_AGE_SECONDS`
  and `DISCOVERY_CACHE_STALE_SECONDS` silently fell back to `60`/`300` on such
  a value, so a typo produced a cache header indistinguishable from a
  deliberate setting, while a typo in `PORT` or the fee ceilings already failed
  the boot. Variables read by this policy: `PORT`, `MAX_TX_FEE_STROOPS`,
  `MAX_TX_FEE_STROOPS_PUBNET`, `PACT_MAX_TX_FEE_STROOPS`,
  `DISCOVERY_CACHE_MAX_AGE_SECONDS`, `DISCOVERY_CACHE_STALE_SECONDS`.
- The container runs with production semantics (#495): the image sets
  `NODE_ENV=production` and the facilitator service in `docker-compose.yml`
  pins it, so the production-only HSTS header is sent and a stray `.env` in the
  build context is no longer loaded at runtime. The image's `CMD` is now
  `node src/server.js` instead of `npm start`, so SIGTERM/SIGINT reach the
  server's graceful-shutdown handlers.
- **Behaviour change:** the dedicated metrics listener binds to `METRICS_HOST`
  (default `127.0.0.1` loopback) instead of `0.0.0.0` (#491). An operator that
  relied on scraping `METRICS_PORT` from another host must now set
  `METRICS_HOST=0.0.0.0` explicitly (behind a firewall or on an internal
  interface). Unset `METRICS_PORT` behaviour is unchanged.
- **Breaking:** API key secrets must be at least 32 characters, enforced at boot
  (#207). The stored digest is a single unsalted SHA-256 — not a work factor — so
  the secret's own entropy is the whole of the key's strength, and a short one is
  also cheap to brute-force offline if the digest ever leaks. A deployment with
  shorter keys will not start until they are regenerated with
  `openssl rand -base64 32`; the error names the offending key id.
- Client IP addresses are pseudonymised before they reach a rate-limit bucket
  key or an audit actor, and are no longer written to logs. This makes the
  claim in `docs/PRIVACY.md` true for shared stores (Redis,
  `RATE_LIMIT_STORE=postgres`, the CRDT store) that previously persisted the raw
  address. `IP_HASH_SECRET` overrides the derived HMAC key (#204).
- **Behaviour change:** `KEY_MANAGER_URL` and `KEY_MANAGER_URL_PUBNET` are
  validated at boot (#675). The URL must be absolute http(s), must not embed
  userinfo, and must be https unless `NODE_ENV` is `development` or `test`; the
  optional `KEY_MANAGER_ALLOWED_HOSTS` allowlist restricts which hosts it may
  name (dot-boundary matching, so `example.com` never accepts
  `evil-example.com`). A deployment whose key-source URL fails these rules will
  not start until it is corrected; unset behaviour is unchanged. Errors name the
  variable and host, never the full URL.
- **Behaviour change:** the payment body schema now bounds the fields the
  transport owns (#676): `paymentRequirements.scheme` is at most 32 characters,
  `network` at most 64, `paymentPayload` at most 16 properties and
  `paymentRequirements` at most 32, and unknown top-level keys are rejected
  with the existing 400 shape. Unknown keys inside `paymentRequirements` and
  inside `paymentPayload.payload` are still accepted — those are the scheme's
  contract. A client sending an unknown top-level field will now see a 400.

### Fixed

- Unchecked remote regions now start with an explicit `{ healthy: false, lastCheck: null }` status instead of an undefined object, and their first successful probe no longer emits a false `remote_recovered` event (#930).
- A provisional catalog listing without `expires_at` is no longer treated as expired, so it stays visible and is not deleted by `pruneExpired`; listings past their expiry remain hidden and pruned (#928).
- MCP `processBatch` now returns a `-32600` invalid-request frame for `null`, `undefined` or any non-array batch instead of throwing before validation (#931).
- In hop-count `TRUST_PROXY` mode, a public TCP peer is treated as a direct client and its `X-Forwarded-For` is ignored; only loopback, link-local or private-network peers are counted as proxy hops (#934).
- Explicit rejection of sub-stroop discovery amounts that truncate to zero stroops in `src/sdk/index.js` (`toStroops`): non-zero fractional values below 1 stroop (10^-7 XLM) now throw a descriptive validation error instead of silently publishing free endpoints (`amount: "0"`), while preserving explicit zero prices ('0', '0.0') and valid BigInt inputs (#697).
- Allowlist validation for MCP tool arguments in `src/mcp/cli.js`: `search_resources` and `get_resource` validate input arguments against strict per-tool schemas (`SEARCH_RESOURCES_ALLOWLIST`, `GET_RESOURCE_ALLOWLIST`) and reject unexpected keys and disallowed array values with `McpInputError` (`isToolError: true`) before requests reach `fetchDiscovery` (#696).
- MCP resource serialization is bounded by an explicit payload byte budget (`MAX_PAYLOAD_BYTES` = 64 KiB) and recursion depth limiter (`MAX_DEPTH` = 10) in `src/mcp/resources.js`. Pretty-printing overhead is dropped in favor of compact JSON on the stdio transport, and an explicit truncation indicator (`_truncated: true` and `[truncated]`) is cleanly embedded when the byte budget is exceeded, preventing stdio buffer stalls and call-stack exhaustion (#695).
- Preflights for unknown routes (`OPTIONS /*`) now run the public CORS hook and return 404 with the route_not_found body, ensuring browser preflight responses carry the appropriate `Access-Control-Allow-Origin` and `Vary` CORS headers rather than failing on a bare 404 (#665).
- JWT verification errors in `createAuthMiddlewareWithJwt` are now mapped to fixed codes (`token_expired`, `insufficient_scope`, or `invalid_token`) and logged server-side, preventing diagnostic `jose` error messages or JWKS URIs from leaking into the 401 response body or audit log (#666).
- Every 401 response from `createAuthMiddleware` and `createAuthMiddlewareWithJwt` now includes a `WWW-Authenticate: Bearer` challenge header per RFC 9110, and the header is documented on all 401 responses in `openapi.yaml` (#667).
- `REQUEST_TIMEOUT_MS` now bounds the catalog reads too (#671): `GET /discovery/resources` and `GET /discovery/search` race the store against the same per-request budget `/verify` and `/settle` already used, answering `{ error: 'internal_error', reason: 'internal_error' }` instead of holding the socket when the store hangs. `/verify` and `/settle` keep their existing `request_timeout` / `submitted_outcome_unknown` mappings.
- `buildFacilitator()` returns `stop()` (#672), which stops every key manager it started, and graceful shutdown calls it. Previously the key-rotation intervals survived `SIGTERM` because nothing exposed or called `KeyManager.stop()`.
- `validateAmount` rejects negative BigInt stroop counts (#756): `toStroops(-1n)` and a discovery declaration with a negative BigInt `pricing.amount` now raise the same `pricing.amount must not be negative` error as negative decimal strings, instead of passing a negative stroop count through to callers.
- In `docs/AUDIT.md`, removed accidental duplicate `## Proposed Scope` heading, restoring valid markdown hierarchy and unambiguous anchor targets (#775).
- In `eval/runner.js`, corrected nDCG@K calculation by truncating sorted ideal relevance scores to top-K (`actualScores.length`) so perfect top-K rankings against larger judgment sets yield nDCG = 1.0 without artificial IDCG denominator inflation (#774).
- A pending idempotency claim now expires (#711): `MemoryIdempotencyStore.begin()`
  records `claimedAt` on the claim, and a claim older than `pendingTimeoutMs`
  (default 60s, configurable per store) is treated as abandoned and taken over
  by the retry. Previously a process that died between `begin()` and
  `complete()`/`fail()` answered 409 to every retry of that key for the rest of
  its lifetime. Claims inside the window still conflict, and records without a
  timestamp are treated as abandoned rather than blocking the key forever.
- One throwing credential subscriber no longer fails a successful Vault fetch
  (#712): `emit` invokes each listener in its own `try`/`catch`, warns with the
  listener's error message (never the credentials), and continues, so the
  remaining subscribers are still notified and `fetchOnce()` resolves with the
  credentials it just fetched.
- `createMultiSignerEngine` refuses an invalid `requestTimeoutMs` at
  construction (#713): a zero, negative, fractional or non-numeric value now
  throws `multi-signer requestTimeoutMs must be a positive integer` instead of
  aborting every co-signer request and reporting all co-signers as failed with
  no diagnostic. `DEFAULT_COSIGNER_TIMEOUT_MS` is unchanged.
- `npm run env:check` now fails on the other direction of drift: a variable
  documented in `.env.example` that no code in `src/` reads. Reads that are
  computed (`env[pluralKey]`, `env[key]`, `env[k]`, `process.env[name]`) and
  names that are compose-only are excused by a per-name allowlist in
  `scripts/check-env-doc.mjs`, each citing the line that reads it — and an
  allowlist entry fails the build once the code it excuses is gone, so the
  list cannot quietly become the blind spot it was written to close (#504).
- Signer secrets are validated with a checksum-aware StrKey decode (#498) in
  `resolveConfig` and `KeyManager`, so a truncated, wrongly-prefixed or
  bad-checksum secret is refused at boot — or when a remote key source is read —
  instead of failing later inside the signer factory. Error messages keep their
  existing wording and never echo the secret.
- The MCP CLI fails closed on a malformed `MAX_FEE_PER_CALL_STROOPS` or
  `MAX_SESSION_SPEND_STROOPS`: the error names the variable and the expected
  unit and the process exits non-zero, instead of a bare `SyntaxError` escaping
  while the module loads (#497).
- README merge-conflict residue removed and the docs-links gate widened to the
  repository root with a conflict-marker scan, so root README damage fails CI
  (#490).
- The dedicated `METRICS_PORT` listener now serves the full exposition
  (registry plus signer-selection series) through the same `renderFullMetrics`
  function as the app `GET /metrics` route, so signer alert series exist on
  the scraped endpoint (#492).
- Bounded outbound deadlines under the house `AbortSignal.timeout` convention:
  the remote key-source fetch (`KEY_MANAGER_FETCH_TIMEOUT_MS`, default 5s,
  with a `keys`-field shape check), the reconciliation RPC
  (`RECONCILIATION_RPC_TIMEOUT_MS`, default 5s) and the three MCP CLI fetches
  (`MCP_FETCH_TIMEOUT_MS`, default 10s, with a deadline message); MCP
  spend-cap parsing names the field that failed (#493).
- A failed re-embed no longer leaves the previous vector attached to a listing
  whose content has changed (#220). An upsert builds the new entry on top of the
  existing one, so it inherited the old vector; when the text changed, the dense
  search leg kept ranking the listing by content that no longer existed — and it
  did so silently, because a failed re-embed only logs a warning. The stale
  vector is now dropped synchronously, before the embed is attempted, so the
  resource ranks lexically while it waits and stays dropped if the re-embed
  fails. Each vector carries a fingerprint of the text it describes, so an
  unchanged listing keeps its vector and skips the provider call entirely.
- The operational probes are no longer counted as payment traffic (#494): the
  exclusion set in `src/app.js` named `/health/ready`, a path no route in this
  server registers, so every readiness poll — the Docker HEALTHCHECK, the
  1-minute external probe `docs/OPERATIONS.md` commits to, every Kubernetes
  readiness probe — incremented `x402_requests_total{route="/readyz"}`, the
  counter the payment dashboards and alerts read. The set now names the
  registered `/readyz`, is exported so `test/observability.test.js` pins every
  entry to a registered GET route (and the probes, `/healthz` and `/metrics`,
  stay excluded while `/verify` and `/settle` keep counting), and
  `docs/OPERATIONS.md` names the routes the app actually serves.
- An `OPTIONS` preflight can now override the method list its route class
  advertises. The DLQ routes (`GET /admin/dlq…`) had been advertising
  `POST, OPTIONS` and `DELETE /discovery/resource` needed a union its class
  default could not express, so the preflight took a `methods` argument rather
  than guessing from the policy name.
- Dependency advisories published 2026-10-02 cleared: `fastify` 5.12.5 (five
  high-severity issues, including an authentication bypass through malformed
  URLs), `@grpc/grpc-js` 1.14.5 (error-message leakage), and `axios` 1.20.0
  pinned through a top-level `overrides` because `@stellar/stellar-sdk` pins it
  exactly. `@stellar/stellar-sdk` moves to 16.3.1 inside the existing
  `^16.2.0` range, so no direct dependency requirement changes.
  `npm audit --audit-level=high` now reports 0 vulnerabilities.
- Catalog descriptions are truncated at 200 characters without splitting a
  surrogate pair (#218). A description whose 200th UTF-16 code unit was the high
  half of an astral character (an emoji in a listing blurb) previously reached
  discovery with an unpaired surrogate attached — not valid UTF-16, rendered as
  U+FFFD by a conformant client and not round-trippable through a `jsonb`
  column. The emitted description is now always valid UTF-16 and never longer
  than 200 code units. The truncation is reported in a new `truncated` list on
  the envelope rather than as a soft drop (#219, below).
- `server.js` now installs `unhandledRejection` / `uncaughtException` handlers
  and reports a listen or metrics-listener bind failure, exiting non-zero with
  a diagnostic instead of dying silently (#205).
- A facilitator throwing a non-Error value (an object, a number) no longer
  surfaces `[object Object]` as `invalidMessage`/`errorMessage`: objects are
  JSON-stringified so their content reaches the client, while Error messages
  and strings pass through unchanged (#369).
- The `EXTENSION-RESPONSES` header on catalogable payments is now encoded
  lazily, when the response is actually serialized, instead of eagerly on
  every verify/settle. The bytes a bazaar client receives are unchanged
  (pinned byte-for-byte by tests); callers that never read the header no
  longer pay the JSON+base64 cost per payment (#368).
- `EXTENSION-RESPONSES` is now bounded to 4096 encoded bytes (#202). The
  envelope is built from caller-controlled fields and was previously unlimited;
  a header over a proxy's cap does not arrive truncated, it kills the response
  — after settlement. Envelopes that fit are byte-identical to before. Ones
  that do not degrade in tiers (drop `reason`, then all detail) while always
  preserving `status`, and each degradation is logged.
- A `description` containing markup is now refused rather than sanitized
  (#217). The previous tag-stripping regex was a sanitizer, not a boundary:
  `<scr<script>ipt>` stripped *to* `<script>`, `&lt;script&gt;` was not matched
  at all, and a truncated `onerror` tag with no closing `>` vanished silently.
  The field is dropped and the rest of the listing still lands
  (`partially landed`). A bare `&` — "Weather & tides" — is not markup and is
  unaffected.
- The dead-letter queue operator purge now rejects an unknown `status` before it
  reaches the database, instead of issuing a `DELETE` whose `WHERE` clause could
  never match and silently reporting zero purged rows (#706).
- `GET /usage` now reports zero counters — and retains every counter field,
  including `catalog_read_rpm` — when the shared rate-limit store throws, instead
  of dropping the fields from the JSON payload (#705).
- Truncated fields are reported in a new `truncated` list on the
  `EXTENSION-RESPONSES` envelope and the `POST /discovery/resources` response,
  separate from `softDrops` (#219). Previously a description shortened to 200
  characters was reported as the soft drop `description_truncated`, which read
  as "this field was dropped" — it was not, and no such field exists. A
  truncated description now reports `truncated: ["description"]` and leaves
  `reason`'s dropped-fields list alone.

- A configured API key whose secret contains a dot is no longer misrouted into
  JWT verification: a failed JWT check now falls back to the timing-safe API key
  comparison before answering 401, so a dotted key authenticates while a genuine
  JWT still verifies with its keyId and scopes (#658).
- The CORS `Access-Control-Expose-Headers` list now includes `X-Request-Id`, so
  a browser can read the request id the facilitator sets on every response,
  after the existing rate-limit entries (#657).
- `readPaymentBody` no longer defaults its route to `verify`: call sites pass the
  route explicitly and values outside `verify`/`settle` are rejected with a
  `TypeError`, so a failed settle returns the settle failure envelope instead of
  the verify one (#656).


## [0.0.1] - 2026-08-11

Initial conformance spike: a minimal x402 facilitator for Stellar, built on
`@x402/stellar`.

### Added

- HTTP transport (`/verify`, `/settle`, `/supported`, `/usage`, health and
  readiness endpoints) over the upstream `ExactStellarScheme`.
- Caller authentication (API keys) and open mode, hop-count `TRUST_PROXY`
  resolution, and CORS by route class.
- Rate limiting and usage metering with a daily sponsored-fee ceiling,
  including shared stores for multi-instance and multi-region deployments.
- The Bazaar catalog: discovery and hybrid search, automatic cataloging,
  Postgres migrations, and an MCP server for agents.
- The `validate-discovery` seller CLI.
- Settlement store, idempotency, webhooks with a transactional outbox and a
  dead-letter queue, structured request logging, audit logging, Prometheus
  metrics, readiness probes and OpenTelemetry tracing.
- Pubnet support as an explicit opt-in with its own signer pool and fee
  ceiling.
