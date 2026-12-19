import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetrics } from '../src/metrics.js';

test('control characters stay inside one scrape sample and literal escapes stay distinct', () => {
  const metrics = createMetrics();
  metrics.incRequests({
    route: '/verify',
    network: 'test',
    outcome: 'error',
    reason: 'a\nb\rc\td"e\\n',
  });
  const lines = metrics.render().trim().split('\n');
  for (const line of lines) {
    assert.match(
      line,
      /^(?:# (?:HELP|TYPE) .+|\w+(?:\{\w+="(?:[^"\\\r\t]|\\[nrt"\\])*"(?:,\w+="(?:[^"\\\r\t]|\\[nrt"\\])*")*\})? [\d.]+)$/,
    );
  }
  assert.deepEqual(
    lines.filter(line => line.startsWith('x402_requests_total{')),
    [
      String.raw`x402_requests_total{route="/verify",network="test",outcome="error",reason="a\nb\rc\td\"e\\n"} 1`,
    ],
  );
});

test('commas and equals in labels do not merge series and insertion order is irrelevant', () => {
  const metrics = createMetrics();
  const first = { network: 'a,route=b', route: 'c' };
  const second = { network: 'a', route: 'b,route=c' };
  for (const labels of [first, second, { route: 'c', network: 'a,route=b' }]) {
    metrics.incRequests(labels);
    metrics.observeRequestDuration({ ...labels, durationSeconds: 1 });
  }
  const lines = metrics.render().split('\n');
  assert.deepEqual(
    lines.filter(line => line.startsWith('x402_requests_total{')),
    [
      'x402_requests_total{route="c",network="a,route=b",outcome="",reason=""} 2',
      'x402_requests_total{route="b,route=c",network="a",outcome="",reason=""} 1',
    ],
  );
  assert.deepEqual(
    lines.filter(line => line.startsWith('x402_request_duration_seconds_count{')),
    [
      'x402_request_duration_seconds_count{route="c",network="a,route=b"} 2',
      'x402_request_duration_seconds_count{route="b,route=c",network="a"} 1',
    ],
  );
});
