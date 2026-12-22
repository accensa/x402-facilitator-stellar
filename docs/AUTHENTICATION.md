# Caller Authentication

The x402 facilitator provides a thin HTTP transport. Authentication in this service refers exclusively to **caller authentication** — identifying and authorizing the *resource server* (or its agent) making the HTTP request.

> **Note:** This is distinct from *buyer authentication*. The buyer is authenticated via the cryptographic signature on their `Authorization` entry on-chain. That verification is performed by the upstream `@x402/stellar` package and is transparent to this transport layer.

## Trust Model

The facilitator operates as a sponsored fee-payer and transaction submitter on behalf of known, trusted resource servers.

Everything else in this document is the route inventory: what is authenticated, what is not, and why.

## Route Inventory

This table is the authoritative answer to "what is authenticated here". It is audited against `src/app.js` route by route, and the audit is enforced by `test/docs-routes.test.js` — adding a route to the app without updating this table fails the test suite, so the next omission is a CI failure rather than a documentation drift.

| Route | Authentication | Rate limited | Open mode (no API keys configured) | Why |
| --- | --- | --- | --- | --- |
| `GET /healthz` | none | no | open | Liveness probe; answers `{ ok: true }` while the process runs. |
| `GET /readyz` | none | no | open | Readiness probe; names the failing dependency per network when unhealthy. |
| `GET /metrics` | none | no | open | Prometheus text exposition for the operator; no caller data. |
| `GET /supported` | none | no | open **by design** | Discovery endpoint: clients must read it before establishing any relationship with the service, so it cannot be gated behind a key they do not have yet. |
| `GET /discovery/resources` | none | no¹ | open **by design** | Catalog read: agents and sellers browse the Bazaar before they hold a key. |
| `GET /discovery/resource` | none | no¹ | open **by design** | Single-resource read, keyed by the `url` query parameter (#222): the point lookup behind the listing, so it carries the same posture and the same rationale. Optional `toolName` narrows to one tool on that URL. `404` with reason `resource_not_found` when nothing matches. |
| `GET /discovery/search` | none | no¹ | open **by design** | Catalog search — same rationale as the listing read, but the more expensive of the two. |
| `GET /pactwright/exact-pacts` | none | no | open **by design** | Pactwright exact-refund pacts for indexers: the payments are on-chain, and the condition is what the seller published in its 402. |
| `POST /discovery/resources` | API key | yes (catalog bucket) | open | Catalog write: creates or overwrites a public listing, so it is metered and audited. |
| `DELETE /discovery/resource` | API key | yes (catalog bucket) | open | Catalog removal, keyed by the `url` query parameter with optional `toolName` (#221): deletes a listing, so it is metered and audited like the write. Any valid key may remove any listing — keys carry no owner, so there is no ownership to enforce. `404` with reason `resource_not_found` when nothing matched. |
| `POST /verify` | API key | yes (verify bucket) | open | Sponsors verification work; consumes resources, so it is metered. |
| `POST /settle` | API key | yes (settle bucket) | open | Sponsors transaction fees; the expensive, money-moving route, so it is metered and audited. |
| `POST /pact/submit` | API key | yes (settle bucket) | open | Sponsors fees for follow-up calls on a configured Pactwright `pact` contract (allow-listed functions only; docs/scheme_pact_stellar.md). Shares `/settle`'s daily fee budget. |
| `GET /settlements/:idempotencyKey` | API key | no | open | Settlement status read, scoped to the caller's `keyId`. |
| `GET /settlements/:idempotencyKey/events` | API key | no | open | Ordered event history for one settlement (#130) — the audit trail behind the status read, scoped to the caller's `keyId`. |
| `GET /usage` | API key — **strict** | n/a (reads the meter) | **refused** | The one route that refuses open mode: it exists to meter authenticated callers, and with no keys there is nothing to meter. Returns `401` with reason `open_mode_usage_forbidden`. |
| `GET /admin/dlq` | API key — **strict** | no | **refused** | Lists dead letters, newest first. Same strict posture as `/usage`: it reads in-flight settlement notifications, which an unauthenticated caller must not see even in open mode. Only registered when a Postgres-backed `DeadLetterStore` is configured. Optional `status` query filters to `pending`, `exhausted`, `resolved`, or `discarded`; any other value answers `400` with reason `invalid_status`. |
| `GET /admin/dlq/:id` | API key — **strict** | no | **refused** | A single dead letter by id. Same strict posture as `/admin/dlq`. `404` with reason `dead_letter_not_found` when the id does not exist. |
| `POST /admin/dlq/:id/replay` | API key — **strict** | no | **refused** | Forces an immediate redelivery attempt outside the backoff schedule. Same strict posture as `/admin/dlq`. `409` if the dead letter is already `resolved` or `discarded`; `502` if the redelivery attempt itself fails. |
| `DELETE /admin/dlq/:id` | API key — **strict** | no | **refused** | Permanently discards a dead letter; it is never retried again. Same strict posture as `/admin/dlq` — this route destroys data, so it is one of the two routes (with replay) that refuses open mode outright rather than merely going unmetered. |
| `OPTIONS <cors-enabled route>` | none | no | open | CORS preflight; cannot carry an API key, so it is answered before credentials matter. |
| anything else | n/a | n/a | n/a | `404` with reason `route_not_found`. |

¹ The discovery read routes are **unauthenticated and unmetered today**. Whether reads should be rate limited — and whether they stay open at all — is tracked in [#135](https://github.com/accensa/x402-facilitator-stellar/issues/135). If that issue only adds metering, the posture here stays "unauthenticated but metered"; if it changes authentication, this table changes with it.

### Open mode means "open, except /usage"

When `FACILITATOR_API_KEYS` is unset or empty, the facilitator runs in **open mode**: every route above that says "open" is truly unauthenticated, and the server logs a loud warning at boot.

The deliberate refusals are `GET /usage` and the four `/admin/dlq` routes, all of which require `requireApiKeyStrict` — stricter than the `requireApiKey` used everywhere else. In open mode `/usage` answers `401` with reason `open_mode_usage_forbidden` instead of serving a meter nobody is metered against, and the `/admin/dlq` routes answer the same way instead of exposing or letting an unauthenticated caller mutate in-flight settlement notifications.

Open mode is acceptable (and often desired) for **public testnet deployments** to allow frictionless developer onboarding. It is strongly discouraged on pubnet, where unauthenticated callers can drain the signer's funds by submitting valid but abusive transactions.

## Configuring API Keys

Keys are configured via the `FACILITATOR_API_KEYS` environment variable as a comma-separated list.

**Format:**
`FACILITATOR_API_KEYS=name1:secret1,name2:secret2`

If a name is omitted (e.g., `FACILITATOR_API_KEYS=secret1,secret2`), keys will be auto-named (e.g., `key_0`, `key_1`). The name (`keyId`) is attached to request contexts for metering and rate-limiting.

**Entropy floor (#207).** A secret must be **at least 32 characters**. Boot fails with the offending key id and a generator command if it is shorter:

```
API key "admin" has a 7-character secret; at least 32 are required. Generate one with: openssl rand -base64 32
```

The floor exists because the digest is a single unsalted SHA-256 — not a work factor — so the secret's own entropy is the whole of the key's strength. `openssl rand -base64 32` yields 44 characters carrying 256 bits of entropy; an 8-character human-chosen word carries a few dozen at best. This is a **breaking change** for deployments with short keys: they will not boot until the keys are regenerated.

**Expiry.** A key may carry an optional expiry as a third field, in **epoch seconds**:

```
FACILITATOR_API_KEYS=admin:<secret>:1798761600
```

A colon-separated third field is why the format is epoch seconds and not ISO-8601 — an ISO timestamp contains colons of its own. The same separator means a **secret must not itself contain a colon**: a trailing `:<digits>` is read as an expiry. `openssl rand -base64 32` never emits one. The expiry is checked **per request**, not at boot: a process that boots with a key valid for one more day must stop accepting it when the day is up, without waiting for a redeploy. An expired key that still matches returns `401` with reason `expired_api_key`.

**Security properties:**
- Keys are resolved at boot time and their SHA-256 digests are held in memory.
- Plaintext keys are **never** logged.
- The `Authorization` header is verified using constant-time string comparison (`crypto.timingSafeEqual`) to prevent timing attacks.

## Rotation and Revocation

Revocation is configured through `FACILITATOR_REVOKED_API_KEYS`, a comma-separated list of key **ids** (not secrets). A listed id is refused on every request with `401` and reason `revoked_api_key`, and the process logs a warning at boot if a listed id matches no configured key (the likely cause being a typo, which would otherwise revoke nothing at all).

```bash
FACILITATOR_API_KEYS=admin:<secret>,agent:<secret>
FACILITATOR_REVOKED_API_KEYS=admin
```

The id lives in config while the secret does not — the secret is hashed at boot and the plaintext is never retained — so revocation names the id. Listing the id rather than deleting the line keeps the revocation a reviewable, auditable act and keeps the secret out of git history as a "deleted" line.

To rotate or revoke a key:
1. Add the id to `FACILITATOR_REVOKED_API_KEYS` (revoke) or add the new key and remove the old entry (rotate).
2. Restart the facilitator process.

Revocation takes effect on restart, but unlike expiry it is then permanent for the life of the process. Because the system doesn't rely on stateful sessions, any in-flight requests using a revoked key that haven't passed the authentication middleware yet will be rejected with a `401 Unauthorized`.

## Making Requests

A caller authenticates by providing a key in the HTTP `Authorization` header. Two formats are supported:

- `Authorization: Bearer <secret>`
- `Authorization: <secret>`

Malformed headers or unrecognized keys will return a `401 Unauthorized` with a distinct `reason` code (e.g., `invalid_api_key`, `missing_auth_header`, `malformed_auth_header`). A key that matches but is no longer usable returns `revoked_api_key` or `expired_api_key` (#207); naming the reason tells an attacker nothing, since they already hold the secret.

## CORS

Cross-origin access is decided **per route class**, because the two classes carry opposite risk:

| Route class | Routes | Default policy |
| --- | --- | --- |
| Public reads | `GET /supported`, `GET /discovery/resources`, `GET /discovery/resource`, `GET /discovery/search`, `GET /pactwright/exact-pacts` (and `/healthz`) | Any origin. These are unauthenticated and carry no credential worth protecting — a browser-based agent or catalog explorer needs them. |
| Authenticated | `POST /verify`, `POST /settle`, `POST /pact/submit`, `GET /usage`, `GET /settlements/:idempotencyKey`, `POST /discovery/resources`, `DELETE /discovery/resource` | **No grant by default.** These routes carry an API key; a permissive policy would let any web page send a caller's key somewhere it should not go. |

Allowed origins for the authenticated class are configured via `CORS_ALLOWED_ORIGINS` as a comma-separated list:

```
CORS_ALLOWED_ORIGINS=https://resource-server.example.com,https://dashboard.example.com
```

When set, the list also narrows the public reads to exactly those origins instead of `*`.

Each entry is a pattern anchored to the whole origin, and a matched origin is reflected with `Access-Control-Allow-Credentials: true`, so the pattern is the whole guard. An entry that matches every origin (`.*`, `https://.*`, `http://.*`) is refused at boot, naming the entry (#896): each compiled pattern is tried against origins on the reserved `.invalid` TLD that no deployment owns. Exact origins and merchant domain patterns such as `https://.*\.merchant\.example` are unaffected. The compiled patterns are logged once at boot (`[CORS] allowlist compiled: ...`).

Notes:

- `Authorization` is not a CORS-safelisted request header, so every browser call to `/verify` or `/settle` triggers a preflight (`OPTIONS`). The preflight is answered with `Authorization` and `Content-Type` in `Access-Control-Allow-Headers`; without a grant the browser blocks the actual request.
- `RateLimit-*`, `Retry-After` and `EXTENSION-RESPONSES` are named in `Access-Control-Expose-Headers`, so rate-limit state and the Bazaar cataloguing outcome are readable from browser JavaScript.
- `/healthz`, `/readyz` and `/metrics` carry no CORS configuration at all: they are operator endpoints, not browser surfaces.

## Preflight caching and revocation (#678)

A browser caches the entire preflight answer — including the
`Access-Control-Allow-Origin` grant — for the seconds named in
`Access-Control-Max-Age`. That window is also the delay before a
`CORS_ALLOWED_ORIGINS` change reaches a browser that already holds an answer:
the server stops granting a removed origin on its next request, but the browser
keeps using the cached grant until it expires. The window is therefore chosen
per route class rather than as one constant:

| Route class | `Access-Control-Max-Age` | Worst-case revocation delay |
| --- | --- | --- |
| Authenticated (`POST /verify`, `POST /settle`, `GET /usage`, …) | `300` | 5 minutes |
| Public reads (`GET /supported`, discovery reads) | `600` | 10 minutes |

Both values used to be a single `86400` (24 hours) written regardless of route
class, so revoking a compromised origin could keep serving it for up to a day.
The 204 response and the other preflight headers (`Access-Control-Allow-Methods`,
`Access-Control-Allow-Headers`) are unchanged.

There is no environment variable for the windows; an operator embedding the app
can override either class through the config object, and a per-policy value
beats the default:

```js
cors: {
  allowedOrigins: ['https://dashboard.example.com'],
  preflightMaxAgeSeconds: { authenticated: 60, public: 600 },
}
```

Only a finite number greater than zero is honoured. `0`, a negative number,
`NaN` and non-numbers are ignored in favour of the class default, so a
misconfiguration can never emit `Access-Control-Max-Age: NaN` or silently make
the grant unbounded.
