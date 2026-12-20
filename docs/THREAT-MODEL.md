# Threat Model

This document outlines the threat model for the X402 Facilitator, organized by asset. 
A key distinction is drawn between controls implemented in this repository ("Ours") and those provided by the upstream `@x402/stellar` package ("Upstream").

| Asset | Threats | Control | Ownership | Residual Risk |
|---|---|---|---|---|
| **Facilitator signing keys** | Theft at rest, in transit, in logs, in memory; blast radius; rotation | Keys are loaded via environment variables; never logged; rotation requires restart. | Ours | Memory extraction if the host is compromised. Blast radius limited to the fee budget. |
| **Sponsored fee budget** | Drain via unmetered settlement; fee-ceiling misconfiguration | `MAX_TX_FEE_STROOPS` ceiling per settlement. Rate limiting to prevent rapid drain. | Ours | Because fee metering conservatively charges the ceiling (Option B) rather than the actual fee, a distributed attack can drain the budget up to the rate limit, and legitimate usage may exhaust the daily budget faster than necessary due to over-counting. |
| **Settlement integrity** | Replay, double-settlement, redirected recipient, amount tampering | `ExactStellarScheme` validates signature, expiration, absence of sub-invocations, and simulates exact transfer. | Upstream | Upstream bug could allow malformed auth entries to pass. |
| **Catalog integrity** | Poisoning, traversal, impersonation | Strict route-template validation; markup in `description` is refused outright rather than sanitized by regex. | Ours | Edge cases in URI parsing might bypass route-template validation. HTML sanitization is explicitly *not* attempted: a regex cannot be a boundary, so the value is dropped instead of scrubbed (see [BAZAAR.md](./BAZAAR.md#why-a-description-with-markup-is-refused-not-sanitised)). |
| **Caller credentials** | Key leakage, timing attacks, weak keys, missing rotation or revocation | API keys passed via headers; constant-time comparison; a 32-character minimum secret enforced at boot (#207) because the digest is an unsalted SHA-256 and the secret carries the whole of the key's strength; optional per-key expiry and an id-based revocation list, both enforced per request rather than at boot (#207); the request logger redacts Authorization/cookie/`*_secret` before logging (`src/logger.js`), and request bodies are never logged. | Ours | Stolen API keys grant full access until rotated. Revocation is a config change plus a restart, so a key withdrawn mid-incident stays valid until the process cycles — expiry is the control that needs no human in the loop. |
| **Availability** | RPC dependency, database dependency, signer exhaustion | Timeouts on RPC/DB calls. (Signer burst handling is a known gap). | Ours | Upstream RPC outages will take down the facilitator. |
| **Privacy** | Who paid whom for what, and who can see it | Strict data minimisation and retention policy. See [PRIVACY.md](./PRIVACY.md). | Ours | Operator with database access can see history up to the retention limits. |
| **MCP tool sandbox** | Secret leakage via `process.env`, runaway memory/CPU/payloads, worker-initiated `process.exit` | Worker threads run only statically registered handlers (`src/mcp/sandbox-handlers.js`) with `env: {}` by default (explicit `allowedEnv` opt-in), V8 heap `resourceLimits`, timeout, and UTF-8 output caps; early worker exit rejects cleanly (#915). | Ours | Worker threads share the host OS process and still have access to Node.js built-ins, filesystem, and network — the sandbox is not an OS/VM boundary for untrusted code (see [MCP.md](./MCP.md#worker-thread-sandbox-boundary-915)). |

## Catalog Poisoning

The facilitator acts as a trust boundary for the Discovery Catalog (Bazaar). Because clients echo the resource block into the payment payload, every field in a listing is attacker-controlled.

Expected attacks include:
- **Path Traversal:** Escaping validation via percent-encoded `..` or scheme separators in `routeTemplate`.
- **Catalog Poisoning:** Forged `serviceName`, oversized `description`, or tag flooding designed to outrank legitimate listings or bloat the index.
- **SSRF / Tracking Probes:** Supplying an `iconUrl` pointing to private IP ranges or tracking pixels.

To mitigate these, the facilitator enforces strict validation and dropping policies. See the **[Validation & Cataloging Policy in BAZAAR.md](./BAZAAR.md#validation--cataloging-policy)** for detailed outcomes on hard/soft drops and resource caps per seller.

**Removal is authenticated but unscoped (#221).** `DELETE /discovery/resource` requires a valid API key, meters against the catalog-write bucket, and audits the actor — but it will remove *any* listing, not only ones the caller registered. Nothing maps an API key to a `payTo`, so there is no ownership relation to enforce; a check that cannot fail is worse than no check, because it reads as a control. The two real controls are the audit event and the fact that removal is not a permanent denial — the seller's next `/verify` re-creates the provisional listing. An operator who needs stronger isolation should give each seller a distinct key and treat the `catalog_delete` trail as the attribution mechanism.
