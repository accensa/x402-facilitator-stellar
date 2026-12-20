// Domain-specific reason codes owned by their respective subsystems:
// - src/catalog/validation.js: catalog policy hard-drop reasons (invalid_declaration,
//   invalid_extension_schema, invalid_pricing_amount, invalid_routeTemplate,
//   invalid_url, invalid_url_scheme, missing_or_invalid_discovery_extension)
// - src/dlq/routes.js: dead-letter queue admin reasons (already_discarded,
//   already_resolved, dead_letter_not_found, invalid_id, invalid_status)
// - src/pact-scheme.js: pact scheme verification/settlement reasons
//   (fee_bump_signing_failed, transaction_failed, transaction_signing_failed,
//   transaction_submission_failed, unexpected_settle_error, invalid_pact_stellar_*)
const freezeReasonTable = table => Object.freeze(table);

export const LOCAL_REASONS = freezeReasonTable({
  invalid_request:
    'The request body is malformed, missing required fields, or structurally impossible.',
  facilitator_error: 'An internal error occurred above the payment scheme processing layer.',
  missing_auth_header: 'The Authorization header is missing from the request.',
  malformed_auth_header: 'The Authorization header is malformed or invalid.',
  invalid_api_key: 'The provided API key is invalid or unauthorized.',
  revoked_api_key: 'The provided API key has been revoked.',
  expired_api_key: 'The provided API key has expired.',
  invalid_token: 'The provided bearer token is invalid.',
  token_expired: 'The provided bearer token has expired.',
  insufficient_scope: 'The authenticated caller does not have the required scope for this route.',
  open_mode_usage_forbidden:
    'The /usage route requires an API key, but the server is running in open mode.',
  rate_limited: 'The caller has exceeded their request rate limit.',
  rate_limit_exceeded: 'The caller has exceeded the request rate limit for the current window.',
  fee_ceiling_exceeded:
    'The caller has exceeded the maximum sponsored transaction fee ceiling for the current window.',
  rate_limit_store_unavailable:
    'The rate limit backing store is temporarily unavailable and requests are failing closed.',
  catalog_rate_limited: 'The caller has exceeded their cataloging rate limit.',
  catalog_read_rate_limited: 'The caller has exceeded their catalog read rate limit.',
  client_address_unresolved: 'The client IP address could not be resolved for rate limiting.',
  catalog_partial: 'The resource was cataloged, but some optional fields were dropped.',
  catalog_success: 'The resource was successfully cataloged.',
  invalid_resource: 'The resource payload is invalid for cataloging.',
  catalog_error: 'An internal error occurred while cataloging the resource.',
  internal_error: 'An internal server error occurred.',
  soroban_rpc_unreachable: 'The Stellar RPC node is unreachable or the circuit breaker is open.',
  settlement_store_unavailable:
    'The settlement store could not be read, so the settlement was refused before anything was submitted; retrying with the same Idempotency-Key is safe once the store recovers.',
  lock_timeout: 'Timed out acquiring the distributed lock for settlement.',
  request_timeout: 'The request timed out before completing.',
  submitted_outcome_unknown:
    'The settlement was submitted to the network, but timed out waiting for confirmation.',
  idempotency_conflict: 'A settlement request with this Idempotency-Key is already in flight.',
  idempotency_key_reused_with_different_payment:
    'The Idempotency-Key was already used for a settlement with different payment terms.',
  invalid_idempotency_key:
    'The Idempotency-Key header exceeds 255 characters or contains disallowed characters.',
  unsupported_scheme_network:
    'The requested payment scheme or network is not supported by this facilitator.',
  pact_scheme_not_configured: 'The pact payment scheme is not configured on this facilitator.',
  readiness_not_configured: 'Readiness checks are not configured on this facilitator.',
  shutdown_in_progress: 'The server is shutting down and not accepting new requests.',
  resource_not_found: 'The requested catalog resource was not found.',
  route_not_found: 'The requested HTTP route does not exist.',
  unsupported_network:
    'The requested network is not served by this facilitator instance, whereas invalid_network is returned when the upstream scheme does not support the network.',
});

export const UPSTREAM_REASONS = freezeReasonTable({
  invalid_x402_version: 'The x402 protocol version is unsupported.',
  invalid_network: 'The specified network is unsupported.',
  invalid_exact_stellar_payload_malformed: 'The Stellar payload is malformed or cannot be parsed.',
  invalid_exact_stellar_payload_wrong_operation:
    'The Stellar transaction contains the wrong operation type.',
  invalid_exact_stellar_payload_unsafe_tx_or_op_source:
    'The Stellar transaction uses an unsafe source account.',
  invalid_exact_stellar_payload_wrong_asset: 'The Stellar transaction transfers the wrong asset.',
  invalid_exact_stellar_payload_wrong_function_name:
    'The Soroban contract invocation uses the wrong function name.',
  invalid_exact_stellar_payload_facilitator_is_payer:
    'The facilitator address is improperly set as the payer.',
  invalid_exact_stellar_payload_wrong_recipient:
    'The Stellar transaction transfers funds to the wrong recipient.',
  invalid_exact_stellar_payload_wrong_amount: 'The Stellar transaction transfers the wrong amount.',
  invalid_exact_stellar_payload_simulation_failed:
    'The Stellar transaction failed simulation on the RPC node.',
  invalid_exact_stellar_payload_fee_exceeds_maximum:
    'The simulated transaction fee exceeds the maximum allowed fee.',
  invalid_exact_stellar_payload_event_not_transfer:
    'The simulated transaction emitted an unexpected event type (not a transfer).',
  invalid_exact_stellar_payload_event_missing_contract_id:
    'The simulated transaction emitted an event missing the contract ID.',
  invalid_exact_stellar_payload_event_wrong_asset:
    'The simulated transfer event involved the wrong asset contract.',
  invalid_exact_stellar_payload_no_transfer_events:
    'The simulated transaction did not emit any transfer events.',
  invalid_exact_stellar_payload_multiple_transfers:
    'The simulated transaction emitted multiple transfer events.',
  invalid_exact_stellar_payload_event_wrong_from:
    'The simulated transfer event originated from the wrong address.',
  invalid_exact_stellar_payload_event_wrong_to:
    'The simulated transfer event was directed to the wrong recipient.',
  invalid_exact_stellar_payload_event_wrong_amount:
    'The simulated transfer event transferred the wrong amount.',
  invalid_exact_stellar_payload_no_auth_entries:
    'The Soroban invocation is missing authorization entries.',
  invalid_exact_stellar_payload_unsupported_credential_type:
    'The authorization entry uses an unsupported credential type.',
  invalid_exact_stellar_payload_facilitator_in_auth:
    'The facilitator address is improperly present in authorization entries.',
  invalid_exact_stellar_signature_expiration_too_far:
    'The authorization signature expires too far in the future.',
  invalid_exact_stellar_payload_has_subinvocations:
    'The Soroban invocation contains unsupported sub-invocations.',
  invalid_exact_stellar_payload_missing_payer_signature:
    'The Soroban invocation is missing the payer signature.',
  invalid_exact_stellar_payload_unexpected_pending_signatures:
    'The Soroban invocation has unexpected pending signatures.',
  invalid_exact_stellar_payload_authorization_not_signed:
    'The Soroban invocation authorization is not signed.',
});
