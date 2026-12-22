## What changed

- `redact()` in `src/logger.js` now trims key names before the sensitive-name check, so a header key with whitespace around it (for example `'authorization '`) is masked.
- `src/log.js` adds `parseLogLevelReport()` and re-exports it from `src/index.js`. It returns `{ level, invalid, raw }` and keeps the `info` fallback. `createRequestLog()` now warns once when `LOG_LEVEL` is invalid. The level check only accepts own keys in `LEVELS`, and the warning redacts the raw value.
- `src/metrics.js` adds the `x402_signer_active{network}` gauge. `KeyManager._install()` increments it by the number of installed entries, and `KeyManager._purgeRetired()` decrements it by the number of purged entries.
- `src/request-validation.js` adds `validateDiscoveryBody()`. It requires `paymentPayload`, validates `paymentRequirements` when present, and checks `paymentPayload.network` against `config.networks` when requirements are absent. `src/payment-body.js` uses this validator and passes the payload network to catalog validation for payload-only registrations.

Closes #951
Closes #952
Closes #953
Closes #954

## Why

- **#951:** `isSensitiveKey()` lowercased a key but did not trim it. A secret header spelled with trailing whitespace, such as `'authorization '`, did not match the redaction list and was logged unchanged.
- **#952:** `parseLogLevel()` silently replaced an invalid `LOG_LEVEL` with `info`, so an operator could not see a typo. The parser now reports whether the value was invalid, and the request logger warns at startup.
- **#953:** The signer gauge never decreased when a retired generation was purged, so `x402_signer_active` (previously only implied by install counts) had no live count. The new gauge is incremented on install and decremented on purge.
- **#954:** `readDiscoveryBody()` called `validatePaymentFields()`, which requires `paymentRequirements`. A discovery body has no `paymentRequirements`, so every manual registration failed. Discovery bodies now use a validator for the fields they actually carry.

The second commit on the branch addresses review findings: inherited property names are rejected as log levels, secret-shaped values are redacted in the invalid `LOG_LEVEL` warning, an unserved `paymentPayload.network` is rejected when `paymentRequirements` is absent, and a payload-only registration keeps its network for catalog validation.

## How it was verified

Commands run locally on commit `4716769`:

- [x] `npm test` — 2890 tests, 2880 pass, 0 fail, 10 skipped.
- [x] `npm run lint` (`eslint .`) — exit 0, no findings.
- [x] `npm run format:check` (`prettier --check .`) — all matched files use Prettier code style.
- [x] `npm run env:check` — OK.

Additional checks:

- Focused tests for changed files: `node --test test/logger.test.js test/request-validation.test.js test/discovery-resource-route.test.js` — 58 pass, 0 fail.
- PR checks on commit `4716769`: `ci`, `docs links`, `dependencies`, `indicators`, and `scan / Scan PR for malware` passed. CodeRabbit re-review was skipped.

## Wire format

- [ ] No
- [x] Yes, and it is described below

| Request | Before | After |
| --- | --- | --- |
| `POST /discovery/resources` with `paymentPayload` only (no `paymentRequirements`) | `400` validation error | `200`, resource registered with `network` from `paymentPayload.network` |
| `POST /discovery/resources` with no `paymentRequirements` and an unserved `paymentPayload.network` | `400` validation error about `paymentRequirements` | `400 { "error": "unsupported_network", "reason": "unsupported_network" }` |
| `POST /discovery/resources` with `paymentRequirements` present | validated as before | unchanged |
| `GET /metrics` | no signer gauge | new gauge family `x402_signer_active{network="..."}` with live signer entries per network |
| Startup with an invalid `LOG_LEVEL` | silent `info` fallback | `info` fallback plus one `console.warn` with a redacted value |

No existing route, status code, reason code, or response field changes for requests that were valid before.

## Anything a reviewer should push back on

- The payload-only network check and network propagation were added after the CodeRabbit review. They close a path that previously skipped the network allowlist for discovery bodies without `paymentRequirements`; bodies that omit both routing fields are still accepted.
- `parseLogLevelReport().raw` still returns the original string. Only the warning sent to `console.warn` is redacted.
- `x402_signer_active` counts entries installed through `KeyManager` with this change. It starts at zero and becomes non-zero when `_install()` runs in the constructor or on a refresh.
- No new dependency was added, and no `verify`/`settle` logic was changed.
