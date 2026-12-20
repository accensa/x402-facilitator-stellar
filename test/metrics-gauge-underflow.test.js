/**
 * Gauge decrement underflow visibility (#916).
 *
 * Clamping `Gauge.dec()` at zero silently hid unmatched decrements in
 * `active_verifications`. Now `dec()` allows negative values and emits a
 * single warning per series on the first underflow, while `set()` stays
 * unchanged.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createMetrics } from '../src/metrics.js';

describe('Gauge.dec underflow visibility (#916)', () => {
  test('decrementing twice after one increment yields -1 and logs one warning', () => {
    const warnings = [];
    const metrics = createMetrics({ warn: msg => warnings.push(msg) });

    metrics.incActiveVerifications();
    metrics.decActiveVerifications();
    assert.match(metrics.render(), /^active_verifications 0$/m);
    assert.equal(warnings.length, 0);

    // Second decrement has no matching increment -> goes negative and warns once.
    metrics.decActiveVerifications();
    assert.match(metrics.render(), /^active_verifications -1$/m);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /active_verifications.*underflowed to -1/);

    // Subsequent underflow decrements remain visible (-2) without spamming warnings.
    metrics.decActiveVerifications();
    assert.match(metrics.render(), /^active_verifications -2$/m);
    assert.equal(warnings.length, 1);
  });

  test('set remains unchanged and does not trigger underflow warnings', () => {
    const warnings = [];
    const metrics = createMetrics({ warn: msg => warnings.push(msg) });

    metrics.setProjectionLag(5);
    metrics.setProjectionLag(0);
    assert.match(metrics.render(), /^x402_projection_lag 0$/m);
    assert.equal(warnings.length, 0);
  });

  test('defaults to console.warn when no custom warn sink is passed', t => {
    const logged = [];
    const originalWarn = console.warn;
    console.warn = msg => logged.push(msg);
    t.after(() => {
      console.warn = originalWarn;
    });

    const metrics = createMetrics();
    metrics.decActiveVerifications();

    assert.match(metrics.render(), /^active_verifications -1$/m);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /active_verifications.*underflowed to -1/);
  });
});
