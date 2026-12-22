import crypto from 'node:crypto';
import { clearInterval, setInterval, setTimeout } from 'node:timers';
import { StrKey } from '@stellar/stellar-sdk';
import { createEd25519Signer } from '@x402/stellar';
import { signerMetrics } from './metrics.js';

function keyId(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

function normaliseKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error('Key source must return a non-empty keys array.');
  }
  const seen = new Set();
  return keys.map(entry => {
    const secret = typeof entry === 'string' ? entry : entry?.secret;
    // Checksum-aware StrKey decode (#498). A first-character test let a
    // truncated or bad-checksum key through, so a corrupt key store failed
    // late inside createEd25519Signer instead of here, before any generation
    // is installed. The message never echoes the key — only the hashed kid is
    // ever named.
    if (!secret || typeof secret !== 'string' || !StrKey.isValidEd25519SecretSeed(secret)) {
      throw new Error('Key source returned an invalid Stellar secret key.');
    }
    const kid = typeof entry === 'string' ? keyId(secret) : entry.kid || keyId(secret);
    if (seen.has(kid)) throw new Error(`Key source returned duplicate kid: ${kid}`);
    seen.add(kid);
    return { kid, secret };
  });
}

export class KeyManager {
  constructor({
    network,
    secrets,
    loadKeys,
    pollIntervalMs = 0,
    createSigner = createEd25519Signer,
  }) {
    if (!network) throw new Error('KeyManager requires a network.');
    this.network = network;
    this.loadKeys = loadKeys;
    this.createSigner = createSigner;
    this.pollIntervalMs = pollIntervalMs;
    this.generations = new Map();
    this.currentGeneration = 0;
    this.timer = null;
    this.refreshPromise = null;
    this.onRefresh = null;
    this.retirementGraceMs = 60_000;
    const hasSecrets =
      secrets !== undefined &&
      secrets !== null &&
      !(Array.isArray(secrets) && secrets.length === 0);
    if (hasSecrets) {
      this._install(normaliseKeys(secrets));
    } else if (typeof loadKeys !== 'function') {
      throw new Error('KeyManager requires either non-empty secrets or a loadKeys function.');
    }
  }

  _install(keys) {
    const generation = ++this.currentGeneration;
    const entries = new Map(
      keys.map(({ kid, secret }) => [
        kid,
        { kid, secret, signer: this.createSigner(secret, this.network), leases: 0 },
      ]),
    );
    this.generations.set(generation, { generation, entries, retiredAt: null });
    signerMetrics.recordInstalled(this.network, entries.size);
    for (const state of this.generations.values()) {
      if (state.generation !== generation && !state.retiredAt) {
        state.retiredAt = Date.now();
        setTimeout(() => {
          this._purgeRetired();
        }, this.retirementGraceMs + 1).unref?.(); // the purge needs the window to be over
      }
    }
    this._purgeRetired();
    return generation;
  }

  _purgeRetired() {
    for (const [generation, state] of this.generations) {
      if (
        generation !== this.currentGeneration &&
        state.retiredAt + this.retirementGraceMs < Date.now() &&
        [...state.entries.values()].every(entry => entry.leases === 0)
      ) {
        this.generations.delete(generation);
        signerMetrics.recordPurged(this.network, state.entries.size);
      }
    }
  }

  getCurrent() {
    return this.generations.get(this.currentGeneration);
  }

  getActiveKeyIds() {
    const current = this.getCurrent();
    return current ? [...current.entries.keys()] : [];
  }

  snapshot() {
    const state = this.getCurrent();
    if (!state) {
      throw new Error('KeyManager has not loaded any keys yet. Call init() or refresh() first.');
    }
    for (const entry of state.entries.values()) entry.leases += 1;
    return {
      generation: state.generation,
      entries: [...state.entries.values()],
      release: () => {
        for (const entry of state.entries.values()) entry.leases = Math.max(0, entry.leases - 1);
        this._purgeRetired();
      },
    };
  }

  async init() {
    if (this.getCurrent()) return false;
    return this.refresh();
  }

  async refresh() {
    if (!this.loadKeys) return false;
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = Promise.resolve()
      .then(() => this.loadKeys())
      .then(async keys => {
        const next = normaliseKeys(keys);
        const current = this.getCurrent();
        if (
          current &&
          next.length === current.entries.size &&
          next.every(({ kid, secret }) => {
            const entry = current.entries.get(kid);
            return (
              entry &&
              crypto.timingSafeEqual(
                crypto.createHash('sha256').update(entry.secret).digest(),
                crypto.createHash('sha256').update(secret).digest(),
              )
            );
          })
        ) {
          return false;
        }
        this._install(next);
        await this.onRefresh?.();
        return true;
      })
      .finally(() => {
        this.refreshPromise = null;
      });
    return this.refreshPromise;
  }

  start() {
    if (!this.loadKeys || this.timer) return;
    if (!this.getCurrent()) {
      this.refresh().catch(err => console.warn(`[KeyManager] refresh failed: ${err.message}`));
    }
    if (this.pollIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.refresh().catch(err => console.warn(`[KeyManager] refresh failed: ${err.message}`));
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export { keyId };
