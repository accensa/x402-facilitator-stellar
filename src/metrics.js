/**
 * In-process Prometheus metrics for the facilitator.
 *
 * Hand-rolled rather than pulling in `prom-client`: the surface is six series
 * and a spike this size should not take a dependency to render a text page. The
 * registry keeps counters/histograms/gauges in Maps and renders the Prometheus
 * exposition format on demand — called by GET /metrics (or a separate
 * METRICS_PORT listener, so it need not sit on the public port).
 *
 * Series required by the operations contract:
 *   x402_requests_total{route,network,outcome,reason}
 *   x402_request_duration_seconds histogram{route,network}
 *   x402_settlements_total{network,outcome}
 *   x402_settlement_fee_stroops histogram{network}
 *   x402_rpc_retries_total{code}
 *   x402_signer_inflight{network,signer}
 *   x402_dlq_depth{status} - dead-letter queue depth; alert if pending+exhausted
 *     exceeds DLQ_ALERT_THRESHOLD (see src/dlq/worker.js)
 *   x402_catalog_cache_lookups_total{tier,outcome} - catalog search cache hits,
 *     misses and errors per tier (see src/catalog/cache.js, #392)
 */

const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

// The actual fee paid, in stroops (1 XLM = 10_000_000 stroops). The ceiling is
// MAX_TX_FEE_STROOPS (default 50_000), so buckets are centred on that range.
const FEE_BUCKETS = [
  1000, 5000, 10000, 25000, 50000, 75000, 100000, 250000, 500000, 1_000_000, 5_000_000,
];

function escapeLabelValue(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/"/g, '\\"');
}

function labelKey(labels) {
  // Serialize pairs so delimiters inside label values cannot change the key.
  return JSON.stringify(
    Object.keys(labels)
      .sort()
      .map(k => [k, String(labels[k] ?? '')]),
  );
}

/** Renders a `{name="v",...}` block for the given label objects, sorted. */
function labelString(labelNames, labels = {}) {
  if (!labelNames || labelNames.length === 0) return '';
  const parts = labelNames.map(n => `${n}="${escapeLabelValue(labels[n])}"`).join(',');
  return `{${parts}}`;
}

class Counter {
  constructor(name, help, labelNames) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    this.series = new Map(); // key -> { labels, value }
  }

  inc(labels = {}, value = 1) {
    const key = labelKey(labels);
    const existing = this.series.get(key);
    if (existing) existing.value += value;
    else this.series.set(key, { labels: { ...labels }, value });
  }

  render() {
    let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} counter\n`;
    for (const { labels, value } of this.series.values()) {
      out += `${this.name}${labelString(this.labelNames, labels)} ${value}\n`;
    }
    return out;
  }
}

class Histogram {
  constructor(name, help, labelNames, buckets) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    this.buckets = buckets;
    this.series = new Map(); // key -> { labels, count, sum, bucketCounts[] }
  }

  observe(labels = {}, value) {
    const key = labelKey(labels);
    let s = this.series.get(key);
    if (!s) {
      s = {
        labels: { ...labels },
        count: 0,
        sum: 0,
        bucketCounts: new Array(this.buckets.length).fill(0),
      };
      this.series.set(key, s);
    }
    s.count += 1;
    s.sum += value;
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]) s.bucketCounts[i] += 1;
    }
  }

  render() {
    let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} histogram\n`;
    for (const { labels, count, sum, bucketCounts } of this.series.values()) {
      const others = this.labelNames.map(n => `${n}="${escapeLabelValue(labels[n])}"`).join(',');
      for (let i = 0; i < this.buckets.length; i++) {
        const le = this.buckets[i];
        out += `${this.name}_bucket{${others}${others ? ',' : ''}le="${le}"} ${bucketCounts[i]}\n`;
      }
      out += `${this.name}_bucket{${others}${others ? ',' : ''}le="+Inf"} ${count}\n`;
      out += `${this.name}_sum{${others}} ${sum}\n`;
      out += `${this.name}_count{${others}} ${count}\n`;
    }
    return out;
  }
}

class Gauge {
  constructor(name, help, labelNames) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    this.series = new Map();
    this.underflowWarned = false;
  }

  set(labels = {}, value) {
    const key = labelKey(labels);
    this.series.set(key, { labels: { ...labels }, value });
  }

  inc(labels = {}, value = 1) {
    const key = labelKey(labels);
    const current = this.series.get(key)?.value ?? 0;
    this.set(labels, current + value);
  }

  dec(labels = {}, value = 1) {
    const key = labelKey(labels);
    const current = this.series.get(key)?.value ?? 0;
    const next = current - value;
    if (next < 0 && !this.underflowWarned) {
      console.warn(`[metrics] Gauge "${this.name}" decremented below zero`);
      this.underflowWarned = true;
    }
    this.set(labels, next);
  }

  render() {
    let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} gauge\n`;
    for (const { labels, value } of this.series.values()) {
      out += `${this.name}${labelString(this.labelNames, labels)} ${value}\n`;
    }
    return out;
  }
}

/**
 * Builds the metrics registry.
 *
 * @returns {object} the registry with `.inc*` / `.observe*` / `.set*` mutators
 *   and a `.render()` that returns the full Prometheus exposition text.
 */
export function createMetrics() {
  const requests = new Counter(
    'x402_requests_total',
    'Total requests, labelled by route, network, outcome and reason.',
    ['route', 'network', 'outcome', 'reason'],
  );
  const duration = new Histogram(
    'x402_request_duration_seconds',
    'Request duration in seconds.',
    ['route', 'network'],
    DURATION_BUCKETS,
  );
  const settlements = new Counter(
    'x402_settlements_total',
    'Settlements by network and outcome (settled|failed).',
    ['network', 'outcome'],
  );
  const fee = new Histogram(
    'x402_settlement_fee_stroops',
    'Actual settlement fee paid, in stroops — the number that tells an operator whether MAX_TX_FEE_STROOPS is sane.',
    ['network'],
    FEE_BUCKETS,
  );
  const rpcRetries = new Counter(
    'x402_rpc_retries_total',
    'Soroban RPC connection-level retries by error code.',
    ['code', 'host'],
  );
  const signerInflight = new Gauge(
    'x402_signer_inflight',
    'In-flight settlements per signer — the sequence-contention signal (#9).',
    ['network', 'signer'],
  );
  const dlqDepth = new Gauge(
    'x402_dlq_depth',
    'Dead-letter queue depth by status (pending, exhausted). Alert when pending+exhausted exceeds DLQ_ALERT_THRESHOLD.',
    ['status'],
  );
  const catalogCache = new Counter(
    'x402_catalog_cache_lookups_total',
    'Catalog search cache lookups by tier (l1|l2) and outcome (hit|miss|error). Hit ratio per tier is the Postgres-CPU signal (#392); a rising l2 error rate means Redis is timing out, not that the cache is cold.',
    ['tier', 'outcome'],
  );

  const activeVerifications = new Gauge(
    'active_verifications',
    'Verifies currently in flight — the scale signal the HPA reads through the Prometheus Adapter (#118).',
    [],
  );
  activeVerifications.set({}, 0);

  // CQRS projection metrics
  const projectionLag = new Gauge(
    'x402_projection_lag',
    'Number of events behind the event stream (projection lag).',
    [],
  );
  projectionLag.set({}, 0);

  const projectionEventsProcessed = new Counter(
    'x402_projection_events_processed_total',
    'Total number of events processed by the projection worker.',
    [],
  );

  const projectionBatchDuration = new Histogram(
    'x402_projection_batch_duration_seconds',
    'Duration of projection batch processing in seconds.',
    [],
    DURATION_BUCKETS,
  );

  const projectionThroughput = new Gauge(
    'x402_projection_throughput_events_per_second',
    'Projection throughput in events/second, observed over the most recent completed projection batch (its processed count divided by its wall duration); the worker in src/settlement-cqrs.js sets it, so averaging the scrape across polls reconstructs the steady-state rate.',
    [],
  );
  projectionThroughput.set({}, 0);

  return {
    incRequests: labels => requests.inc(labels),
    observeRequestDuration: ({ route, network, durationSeconds }) =>
      duration.observe({ route, network }, durationSeconds),
    incSettlements: labels => settlements.inc(labels),
    observeSettlementFee: ({ network, feeStroops }) => fee.observe({ network }, feeStroops),
    incRpcRetry: ({ code, host }) =>
      rpcRetries.inc({ code: code ?? 'unknown', host: host ?? 'unknown' }),
    setSignerInflight: ({ network, signer, value }) =>
      signerInflight.set({ network, signer }, value),
    setDlqDepth: ({ status, value }) => dlqDepth.set({ status }, value),
    /**
     * Records one catalog-cache lookup. Sink for `CatalogSearchCache`'s
     * `onLookup` option; see src/catalog/cache.js.
     */
    incCatalogCacheLookup: ({ tier, outcome }) =>
      catalogCache.inc({ tier: tier ?? 'unknown', outcome: outcome ?? 'unknown' }),
    incActiveVerifications: () => activeVerifications.inc({}),
    decActiveVerifications: () => activeVerifications.dec({}),

    // CQRS projection metrics
    setProjectionLag: lag => projectionLag.set({}, lag),
    incProjectionEventsProcessed: count => projectionEventsProcessed.inc({}, count),
    observeProjectionBatchDuration: duration => projectionBatchDuration.observe({}, duration),
    setProjectionThroughput: throughput => projectionThroughput.set({}, throughput),

    render: () =>
      [
        requests,
        duration,
        settlements,
        fee,
        rpcRetries,
        signerInflight,
        dlqDepth,
        catalogCache,
        activeVerifications,
        projectionLag,
        projectionEventsProcessed,
        projectionBatchDuration,
        projectionThroughput,
      ]
        .map(m => m.render())
        .join(''),
  };
}

/**
 * Signer metrics for monitoring sequence contention and inflight operations (#9).
 */

class SignerMetrics {
  constructor() {
    /** @type {Map<string, {network: string, signer: string, count: number}>} */
    this.selectedTotal = new Map();
    /** @type {Map<string, {network: string, signer: string, count: number}>} */
    this.inflight = new Map();
    /** @type {Map<string, number>} live signer entries per network */
    this.activeSigners = new Map();
  }

  /** Stable composite key that avoids collision with ':' inside network names. */
  _key(network, signer) {
    return `${network}\0${signer}`;
  }

  /**
   * Record that a signer was selected for a network.
   * @param {string} network
   * @param {string} signer
   */
  recordSelection(network, signer) {
    const key = this._key(network, signer);
    const entry = this.selectedTotal.get(key) ?? { network, signer, count: 0 };
    entry.count += 1;
    this.selectedTotal.set(key, entry);
  }

  /**
   * Record signer entries installed for a network.
   * @param {string} network
   * @param {number} [count=1]
   */
  recordInstalled(network, count = 1) {
    if (count <= 0) return;
    this.activeSigners.set(network, (this.activeSigners.get(network) ?? 0) + count);
  }

  /**
   * Record signer entries removed when a retired generation is purged.
   * @param {string} network
   * @param {number} [count=1]
   */
  recordPurged(network, count = 1) {
    if (count <= 0) return;
    const current = this.activeSigners.get(network) ?? 0;
    this.activeSigners.set(network, Math.max(0, current - count));
  }

  /**
   * Increment inflight count for a signer.
   * @param {string} network
   * @param {string} signer
   */
  incrementInflight(network, signer) {
    const key = this._key(network, signer);
    const entry = this.inflight.get(key) ?? { network, signer, count: 0 };
    entry.count += 1;
    this.inflight.set(key, entry);
  }

  /**
   * Decrement inflight count for a signer.
   * @param {string} network
   * @param {string} signer
   */
  decrementInflight(network, signer) {
    const key = this._key(network, signer);
    const entry = this.inflight.get(key) ?? { network, signer, count: 0 };
    entry.count = Math.max(0, entry.count - 1);
    this.inflight.set(key, entry);
  }

  /**
   * Generate Prometheus formatted metrics text.
   *
   * x402_signer_inflight is deliberately NOT rendered here: the registry gauge
   * fed by `setSignerInflight` is that series' single owner, and GET /metrics
   * concatenates this text after `createMetrics().render()`. A second HELP/TYPE
   * pair for the same name made the exposition declare the series twice — a
   * scrape-time parse error — and the private inflight map disagreed with the
   * registry gauge because nothing feeds it (see #558). The selection counter
   * is the only series this class uniquely owns.
   * @returns {string}
   */
  toPrometheusText() {
    const lines = [
      '# HELP x402_signer_selected_total Total times a signer was selected by network.',
      '# TYPE x402_signer_selected_total counter',
    ];

    for (const { network, signer, count } of this.selectedTotal.values()) {
      lines.push(
        `x402_signer_selected_total{network="${escapeLabelValue(network)}",signer="${escapeLabelValue(signer)}"} ${count}`,
      );
    }

    lines.push(
      '# HELP x402_signer_active Live signer entries installed by network and not yet purged.',
      '# TYPE x402_signer_active gauge',
    );
    for (const [network, count] of this.activeSigners) {
      lines.push(`x402_signer_active{network="${escapeLabelValue(network)}"} ${count}`);
    }

    return lines.join('\n') + '\n';
  }
}

export const signerMetrics = new SignerMetrics();
