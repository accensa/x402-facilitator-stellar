import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyManager, keyId } from '../src/key-manager.js';
import { signerMetrics } from '../src/metrics.js';

// Real ed25519 seed fixtures: normaliseKeys validates each key with a
// checksum-aware StrKey decode (#498), so an "S"-prefixed placeholder is no
// longer a valid input.
const first = 'SAO2MAIQCR5T27QDICO3QJTD2YZ4PMEAVLCLQ6AANVGPCZ53TEACPDOQ';
const second = 'SDKL5BFVNLUCIP64CY3ZXSEAOQYJ7YNG35OKBFUW5QEZNZRKV6Q5DER6';

/** 56 chars starting with S, but the last base32 digit breaks the StrKey checksum. */
const badChecksum = `${first.slice(0, 55)}${first[55] === 'A' ? 'B' : 'A'}`;

function signer(secret, network) {
  return { address: `${network}:${secret[1]}` };
}

test('KeyManager derives stable key IDs and rotates without purging leased generations', async () => {
  let keys = [first];
  const manager = new KeyManager({
    network: 'stellar:testnet',
    secrets: keys,
    loadKeys: async () => keys,
    createSigner: signer,
  });

  const original = manager.snapshot();
  assert.deepEqual(manager.getActiveKeyIds(), [keyId(first)]);

  keys = [second];
  assert.equal(await manager.refresh(), true);
  assert.deepEqual(manager.getActiveKeyIds(), [keyId(second)]);
  assert.equal(manager.generations.size, 2);

  manager.retirementGraceMs = -1; // window already over
  original.release();
  assert.equal(manager.generations.size, 1);
  assert.equal(await manager.refresh(), false);
});

test('KeyManager rejects invalid and duplicate keys', () => {
  assert.throws(
    () =>
      new KeyManager({
        network: 'stellar:testnet',
        secrets: ['not-a-secret'],
        createSigner: signer,
      }),
    /invalid Stellar secret key/,
  );

  assert.throws(
    () =>
      new KeyManager({
        network: 'stellar:testnet',
        secrets: [
          { kid: 'same', secret: first },
          { kid: 'same', secret: second },
        ],
        createSigner: signer,
      }),
    /duplicate kid/,
  );
});

test('KeyManager rejects a bad-checksum seed before creating a generation (#498)', () => {
  let error;
  try {
    new KeyManager({
      network: 'stellar:testnet',
      secrets: [badChecksum],
      createSigner: signer,
    });
  } catch (err) {
    error = err;
  }
  assert.ok(error, 'the constructor must reject the key before installing a generation');
  assert.match(error.message, /invalid Stellar secret key/);
  assert.ok(!error.message.includes(badChecksum), 'the error must not echo the secret material');
});

test('KeyManager rejects a wrongly-prefixed seed (wrong StrKey version) (#498)', () => {
  // A public key shares the 56-character StrKey shape but not the seed version
  // byte, so the old first-character test could not tell them apart.
  const wrongVersion = 'GAZILSAJN5CE5KZWBNTUTWF7TTFIMJ3BSBCBUIVR56QKBGW3BPSIZ2TW';
  assert.throws(
    () =>
      new KeyManager({
        network: 'stellar:testnet',
        secrets: [wrongVersion],
        createSigner: signer,
      }),
    /invalid Stellar secret key/,
  );
});

test('signer active gauge decrements when a retired generation is purged (#953)', async () => {
  const network = 'stellar:testnet#gauge-953';
  let keys = [first];
  const manager = new KeyManager({
    network,
    secrets: keys,
    loadKeys: async () => keys,
    createSigner: signer,
  });
  const gauge = () => {
    const line = signerMetrics
      .toPrometheusText()
      .split('\n')
      .find(l => l.startsWith('x402_signer_active{') && l.includes(`network="${network}"`));
    return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : 0;
  };

  assert.equal(gauge(), 1, 'install increments the gauge');
  const original = manager.snapshot();
  manager.retirementGraceMs = 0;
  keys = [second];
  assert.equal(await manager.refresh(), true);
  assert.equal(manager.generations.size, 2);
  assert.equal(gauge(), 2, 'the retired generation still counts until it is purged');

  // #944 made the grace window exclusive, so a generation can only be purged
  // once the clock has moved past `retiredAt + retirementGraceMs`. Give the
  // 0ms window one tick to pass; the held snapshot lease keeps it alive.
  await new Promise(resolve => setTimeout(resolve, 2));
  original.release();
  assert.equal(manager.generations.size, 1);
  assert.equal(gauge(), 1, 'purge decrements the gauge to the live signer count');
});

test('KeyManager refresh rejects a malformed key before installing a generation (#498)', async () => {
  const manager = new KeyManager({
    network: 'stellar:testnet',
    secrets: [first],
    loadKeys: async () => [badChecksum],
    createSigner: signer,
  });

  await assert.rejects(() => manager.refresh(), /invalid Stellar secret key/);
  assert.equal(manager.generations.size, 1, 'a corrupt key source must not create a generation');
});

test('a retired generation survives its whole grace window and is purged after it', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  let keys = [first];
  const manager = new KeyManager({
    network: 'stellar:testnet',
    secrets: keys,
    loadKeys: async () => keys,
    createSigner: signer,
  });
  keys = [second];
  await manager.refresh();

  // Releasing a snapshot of the current generation runs the purge without waiting for the timer.
  const purge = () => manager.snapshot().release();

  t.mock.timers.tick(manager.retirementGraceMs);
  purge();
  assert.equal(manager.generations.size, 2, 'still held at the boundary');

  t.mock.timers.tick(1);
  purge();
  assert.equal(manager.generations.size, 1, 'purged once the window is over');
});
