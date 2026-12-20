import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetrics, signerMetrics } from '../src/metrics.js';
import { renderFullMetrics } from '../src/app.js';

function familyNames(text) {
  return text
    .split('\n')
    .filter(line => line.startsWith('# HELP '))
    .map(line => line.split(' ')[2]);
}

function populated() {
  const registry = createMetrics();
  registry.incRequests({
    route: '/verify',
    network: 'stellar:testnet',
    outcome: 'ok',
    reason: 'none',
  });
  registry.observeRequestDuration({
    route: '/verify',
    network: 'stellar:testnet',
    durationSeconds: 0.02,
  });
  signerMetrics.recordSelection('stellar:testnet', 'GSORTED949');
  return registry;
}

test('renderFullMetrics orders metric families by name (#949)', () => {
  const names = familyNames(renderFullMetrics(populated()));
  assert.ok(names.length > 3, `expected several families, got ${names.join(',')}`);
  assert.deepEqual(names, [...names].sort());
});

test('the order does not depend on registration order (#949)', () => {
  // Two registries whose families arrive in opposite order, as when a metric is
  // registered lazily in one process and eagerly in another.
  const a = { render: () => '# HELP zeta z\n# TYPE zeta counter\nzeta 1\n' };
  const b = { render: () => '# HELP alpha a\n# TYPE alpha counter\nalpha 1\n' };
  const merge = (first, second) => ({ render: () => first.render() + second.render() });
  const ab = familyNames(renderFullMetrics(merge(a, b)));
  const ba = familyNames(renderFullMetrics(merge(b, a)));
  assert.deepEqual(ab, ba);
  assert.ok(ab.indexOf('alpha') < ab.indexOf('zeta'));
});

test('sorting drops and adds no line, and keeps each family whole (#949)', () => {
  const registry = populated();
  const raw = registry.render() + signerMetrics.toPrometheusText();
  const sorted = renderFullMetrics(registry);

  assert.deepEqual(sorted.split('\n').sort(), raw.split('\n').sort(), 'same lines, any order');
  assert.ok(sorted.endsWith('\n'), 'exposition still ends with a newline');

  // A histogram's samples keep the order the format needs: buckets in ascending
  // le, +Inf, then _sum, then _count, directly under its own HELP/TYPE.
  const lines = sorted.split('\n');
  const start = lines.indexOf(
    lines.find(l => l.startsWith('# HELP x402_request_duration_seconds ')),
  );
  assert.ok(start >= 0, 'histogram family present');
  assert.match(lines[start + 1], /^# TYPE x402_request_duration_seconds histogram$/);
  const samples = [];
  for (let i = start + 2; i < lines.length && !lines[i].startsWith('# HELP '); i++) {
    if (lines[i]) samples.push(lines[i].split('{')[0].split(' ')[0]);
  }
  assert.equal(samples.at(-1), 'x402_request_duration_seconds_count');
  assert.equal(samples.at(-2), 'x402_request_duration_seconds_sum');
  assert.ok(samples.slice(0, -2).every(n => n === 'x402_request_duration_seconds_bucket'));
});

test('text before the first HELP line stays in front (#949)', () => {
  const out = renderFullMetrics({ render: () => 'base\n' });
  assert.ok(out.startsWith('base\n'));
});
