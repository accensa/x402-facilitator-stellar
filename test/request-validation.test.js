import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePaymentBody,
  validatePaymentFields,
  validateDiscoveryBody,
} from '../src/request-validation.js';

const config = { networks: ['stellar:testnet'] };

const VALID_REQUIREMENTS = {
  scheme: 'exact',
  network: 'stellar:testnet',
  asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  maxAmountRequired: '1000',
  payTo: 'GCALKSGAZRJLSUEJT3M5W6LN4R7XQOLIRCOS6ZA6EDZVTZDBIIPPFKJ6',
};

const VALID_PAYLOAD = {
  x402Version: 2,
  scheme: 'exact',
  network: 'stellar:testnet',
  payload: { transaction: 'AAAAAgAAAA...' },
};

const VALID_DISCOVERY_PAYLOAD = {
  x402Version: 2,
  resource: { url: 'https://api.example.com/weather', serviceName: 'weather' },
  extensions: {
    bazaar: {
      info: { input: { type: 'http', method: 'GET' } },
      schema: { type: 'object' },
    },
  },
};

test('accepts a discovery body without paymentRequirements (#954)', () => {
  const result = validateDiscoveryBody({ paymentPayload: VALID_DISCOVERY_PAYLOAD }, config);
  assert.equal(result.valid, true);
  assert.deepEqual(result.paymentPayload, VALID_DISCOVERY_PAYLOAD);
});

test('rejects an unserved paymentPayload.network when requirements are absent (#954)', () => {
  const result = validateDiscoveryBody(
    { paymentPayload: { ...VALID_DISCOVERY_PAYLOAD, network: 'stellar:pubnet' } },
    config,
  );
  assert.equal(result.valid, false);
  assert.equal(result.field, 'paymentPayload.network');
  assert.equal(result.reason, 'unsupported_network');
});

test('accepts a served paymentPayload.network when requirements are absent (#954)', () => {
  const result = validateDiscoveryBody(
    { paymentPayload: { ...VALID_DISCOVERY_PAYLOAD, network: 'stellar:testnet' } },
    config,
  );
  assert.equal(result.valid, true);
});

test('rejects a discovery body missing paymentPayload (#954)', () => {
  const result = validateDiscoveryBody({ paymentRequirements: VALID_REQUIREMENTS }, config);
  assert.equal(result.valid, false);
  assert.equal(result.field, 'paymentPayload');
  assert.equal(result.reason, 'invalid_request');
});

test('validates optional paymentRequirements on a discovery body (#954)', () => {
  const result = validateDiscoveryBody(
    {
      paymentPayload: VALID_DISCOVERY_PAYLOAD,
      paymentRequirements: { ...VALID_REQUIREMENTS, network: 'stellar:pubnet' },
    },
    config,
  );
  assert.equal(result.valid, false);
  assert.equal(result.field, 'paymentRequirements.network');
  assert.equal(result.reason, 'unsupported_network');
});

test('accepts a conformant body unchanged', () => {
  const result = validatePaymentBody(
    { paymentPayload: VALID_PAYLOAD, paymentRequirements: VALID_REQUIREMENTS },
    config,
  );
  assert.equal(result.valid, true);
  assert.deepEqual(result.paymentPayload, VALID_PAYLOAD);
  assert.deepEqual(result.paymentRequirements, VALID_REQUIREMENTS);
});

test('rejects a missing paymentPayload', () => {
  const result = validatePaymentBody({ paymentRequirements: VALID_REQUIREMENTS }, config);
  assert.equal(result.valid, false);
  assert.equal(result.field, 'paymentPayload');
  assert.equal(result.reason, 'invalid_request');
  assert.ok(result.message);
});

for (const bad of ['a string', 42, true, null, ['array'], undefined]) {
  test(`rejects paymentPayload of type ${typeof bad} (${JSON.stringify(bad)})`, () => {
    const result = validatePaymentBody(
      { paymentPayload: bad, paymentRequirements: VALID_REQUIREMENTS },
      config,
    );
    assert.equal(result.valid, false);
    assert.equal(result.field, 'paymentPayload');
    assert.equal(result.reason, 'invalid_request');
  });
}

test('rejects a non-object paymentRequirements', () => {
  const result = validatePaymentBody(
    { paymentPayload: VALID_PAYLOAD, paymentRequirements: 'nope' },
    config,
  );
  assert.equal(result.valid, false);
  assert.equal(result.field, 'paymentRequirements');
  assert.equal(result.reason, 'invalid_request');
});

test('rejects paymentRequirements.scheme that is missing or not a string', () => {
  const result = validatePaymentBody(
    {
      paymentPayload: VALID_PAYLOAD,
      paymentRequirements: { ...VALID_REQUIREMENTS, scheme: 123 },
    },
    config,
  );
  assert.equal(result.valid, false);
  assert.equal(result.field, 'paymentRequirements.scheme');
  assert.equal(result.reason, 'invalid_request');
});

test('rejects a network outside config.networks with a distinct reason', () => {
  const result = validatePaymentBody(
    {
      paymentPayload: VALID_PAYLOAD,
      paymentRequirements: { ...VALID_REQUIREMENTS, network: 'stellar:pubnet' },
    },
    config,
  );
  assert.equal(result.valid, false);
  assert.equal(result.field, 'paymentRequirements.network');
  assert.equal(result.reason, 'unsupported_network');
  // Must be distinct from invalid_request so a client can branch on it.
  assert.notEqual(result.reason, 'invalid_request');
});

test('does not inspect paymentPayload.payload at all', () => {
  // An unrecognised or oddly-shaped field inside payload must never cause a
  // rejection here — that is the scheme's contract, not the transport's.
  const payload = {
    ...VALID_PAYLOAD,
    payload: { transaction: 'AAAAAgAAAA...', somethingUpstreamMightAddLater: [1, 2, 3] },
  };
  const result = validatePaymentBody(
    { paymentPayload: payload, paymentRequirements: VALID_REQUIREMENTS },
    config,
  );
  assert.equal(result.valid, true);
  assert.deepEqual(result.paymentPayload.payload, payload.payload);
});

test('accepts paymentPayload that omits scheme and/or network (#870)', () => {
  const { scheme: _s, network: _n, ...minimalPayload } = VALID_PAYLOAD;
  const bothOmitted = validatePaymentBody(
    { paymentPayload: minimalPayload, paymentRequirements: VALID_REQUIREMENTS },
    config,
  );
  assert.equal(bothOmitted.valid, true);

  const schemeOnly = validatePaymentFields({
    paymentPayload: { ...minimalPayload, scheme: 'exact' },
    paymentRequirements: VALID_REQUIREMENTS,
  });
  assert.equal(schemeOnly.valid, true);

  const networkOnly = validatePaymentFields({
    paymentPayload: { ...minimalPayload, network: 'stellar:testnet' },
    paymentRequirements: VALID_REQUIREMENTS,
  });
  assert.equal(networkOnly.valid, true);
});

test('rejects paymentPayload.network mismatch in both directions with one reason code (#870)', () => {
  const dualConfig = { networks: ['stellar:testnet', 'stellar:pubnet'] };

  // Requirement names testnet, payload names pubnet
  const testnetReqPubnetPayload = validatePaymentBody(
    {
      paymentPayload: { ...VALID_PAYLOAD, network: 'stellar:pubnet' },
      paymentRequirements: { ...VALID_REQUIREMENTS, network: 'stellar:testnet' },
    },
    dualConfig,
  );
  assert.equal(testnetReqPubnetPayload.valid, false);
  assert.equal(testnetReqPubnetPayload.field, 'paymentPayload.network');
  assert.equal(testnetReqPubnetPayload.reason, 'payload_requirements_mismatch');
  assert.match(testnetReqPubnetPayload.message, /paymentPayload\.network/);

  // Requirement names pubnet, payload names testnet
  const pubnetReqTestnetPayload = validatePaymentBody(
    {
      paymentPayload: { ...VALID_PAYLOAD, network: 'stellar:testnet' },
      paymentRequirements: { ...VALID_REQUIREMENTS, network: 'stellar:pubnet' },
    },
    dualConfig,
  );
  assert.equal(pubnetReqTestnetPayload.valid, false);
  assert.equal(pubnetReqTestnetPayload.field, 'paymentPayload.network');
  assert.equal(pubnetReqTestnetPayload.reason, 'payload_requirements_mismatch');
  assert.match(pubnetReqTestnetPayload.message, /paymentPayload\.network/);

  // validatePaymentFields also catches the mismatch directly
  const direct = validatePaymentFields({
    paymentPayload: { ...VALID_PAYLOAD, network: 'stellar:pubnet' },
    paymentRequirements: { ...VALID_REQUIREMENTS, network: 'stellar:testnet' },
  });
  assert.equal(direct.valid, false);
  assert.equal(direct.field, 'paymentPayload.network');
  assert.equal(direct.reason, 'payload_requirements_mismatch');
});

test('rejects paymentPayload.scheme mismatch in both directions with the same reason code (#870)', () => {
  // Requirement names exact, payload names pact
  const exactReqPactPayload = validatePaymentBody(
    {
      paymentPayload: { ...VALID_PAYLOAD, scheme: 'pact' },
      paymentRequirements: { ...VALID_REQUIREMENTS, scheme: 'exact' },
    },
    config,
  );
  assert.equal(exactReqPactPayload.valid, false);
  assert.equal(exactReqPactPayload.field, 'paymentPayload.scheme');
  assert.equal(exactReqPactPayload.reason, 'payload_requirements_mismatch');
  assert.match(exactReqPactPayload.message, /paymentPayload\.scheme/);

  // Requirement names pact, payload names exact
  const pactReqExactPayload = validatePaymentBody(
    {
      paymentPayload: { ...VALID_PAYLOAD, scheme: 'exact' },
      paymentRequirements: { ...VALID_REQUIREMENTS, scheme: 'pact' },
    },
    config,
  );
  assert.equal(pactReqExactPayload.valid, false);
  assert.equal(pactReqExactPayload.field, 'paymentPayload.scheme');
  assert.equal(pactReqExactPayload.reason, 'payload_requirements_mismatch');
  assert.match(pactReqExactPayload.message, /paymentPayload\.scheme/);
});

test('missing, empty, and non-string scheme get distinct messages (#946)', () => {
  const { scheme: _omitted, ...withoutScheme } = VALID_REQUIREMENTS;
  const missing = validatePaymentFields({
    paymentPayload: VALID_PAYLOAD,
    paymentRequirements: withoutScheme,
  });
  const empty = validatePaymentFields({
    paymentPayload: VALID_PAYLOAD,
    paymentRequirements: { ...VALID_REQUIREMENTS, scheme: '' },
  });
  const wrongType = validatePaymentFields({
    paymentPayload: VALID_PAYLOAD,
    paymentRequirements: { ...VALID_REQUIREMENTS, scheme: 123 },
  });

  for (const result of [missing, empty, wrongType]) {
    assert.equal(result.valid, false);
    assert.equal(result.field, 'paymentRequirements.scheme');
    assert.equal(result.reason, 'invalid_request');
  }
  assert.match(missing.message, /is required/);
  assert.match(empty.message, /must not be empty/);
  assert.match(wrongType.message, /must be a string/);
  assert.notEqual(missing.message, empty.message);
});
