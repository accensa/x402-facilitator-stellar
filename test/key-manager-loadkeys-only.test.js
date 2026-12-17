import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyManager, keyId } from '../src/key-manager.js';

const first = 'SAO2MAIQCR5T27QDICO3QJTD2YZ4PMEAVLCLQ6AANVGPCZ53TEACPDOQ';
const second = 'SDKL5BFVNLUCIP64CY3ZXSEAOQYJ7YNG35OKBFUW5QEZNZRKV6Q5DER6';

function signer(secret, network) {
  return { address: `${network}:${secret[1]}` };
}

test('KeyManager constructs with loadKeys alone (omitted secrets) and loads via init()', async () => {
  let loadCount = 0;
  const manager = new KeyManager({
    network: 'stellar:testnet',
    loadKeys: async () => {
      loadCount += 1;
      return [first];
    },
    createSigner: signer,
  });

  assert.equal(manager.currentGeneration, 0);
  assert.equal(manager.getCurrent(), undefined);
  assert.deepEqual(manager.getActiveKeyIds(), []);
  assert.throws(() => manager.snapshot(), /has not loaded any keys yet/);

  const loaded = await manager.init();
  assert.equal(loaded, true);
  assert.equal(loadCount, 1);
  assert.equal(manager.currentGeneration, 1);
  assert.deepEqual(manager.getActiveKeyIds(), [keyId(first)]);

  const snap = manager.snapshot();
  assert.equal(snap.generation, 1);
  assert.equal(snap.entries.length, 1);
  assert.deepEqual(snap.entries[0].signer, signer(first, 'stellar:testnet'));
  snap.release();

  // Subsequent init() is a no-op once a generation is installed.
  assert.equal(await manager.init(), false);
  assert.equal(loadCount, 1);
});

test('KeyManager constructs with empty secrets array when loadKeys is provided and resolves via refresh()', async () => {
  let keys = [first];
  let refreshHookCalls = 0;
  const manager = new KeyManager({
    network: 'stellar:testnet',
    secrets: [],
    loadKeys: async () => keys,
    createSigner: signer,
  });
  manager.onRefresh = () => {
    refreshHookCalls += 1;
  };

  assert.equal(await manager.refresh(), true);
  assert.equal(refreshHookCalls, 1);
  assert.deepEqual(manager.getActiveKeyIds(), [keyId(first)]);

  // Identical reload returns false and does not bump generation.
  assert.equal(await manager.refresh(), false);
  assert.equal(manager.currentGeneration, 1);

  // Rotating to a second key installs generation 2.
  keys = [second];
  assert.equal(await manager.refresh(), true);
  assert.equal(refreshHookCalls, 2);
  assert.equal(manager.currentGeneration, 2);
  assert.deepEqual(manager.getActiveKeyIds(), [keyId(second)]);
});

test('KeyManager throws an informative error when neither secrets nor loadKeys is provided', () => {
  assert.throws(
    () =>
      new KeyManager({
        network: 'stellar:testnet',
        createSigner: signer,
      }),
    /requires either non-empty secrets or a loadKeys function/,
  );

  assert.throws(
    () =>
      new KeyManager({
        network: 'stellar:testnet',
        secrets: [],
        createSigner: signer,
      }),
    /requires either non-empty secrets or a loadKeys function/,
  );

  assert.throws(
    () =>
      new KeyManager({
        network: 'stellar:testnet',
        secrets: null,
        loadKeys: 'not-a-function',
        createSigner: signer,
      }),
    /requires either non-empty secrets or a loadKeys function/,
  );
});

test('KeyManager deduplicates concurrent init() calls against a single loadKeys invocation', async () => {
  let loadCount = 0;
  const manager = new KeyManager({
    network: 'stellar:testnet',
    loadKeys: async () => {
      loadCount += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return [first, second];
    },
    createSigner: signer,
  });

  const [r1, r2] = await Promise.all([manager.init(), manager.init()]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(loadCount, 1);
  assert.deepEqual(manager.getActiveKeyIds(), [keyId(first), keyId(second)]);
});
