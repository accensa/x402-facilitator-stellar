/**
 * Pactwright exact-refund pacts: what the seller said, next to what this facilitator settled.
 *
 * An exact-refund pact is a plain USDC transfer, so nothing on-chain names it. The seller (the Pactwright
 * Kit paywall) derives the pact id once the payment is verified and adds it to the `extra.pactwright` of
 * the requirement it sends to /settle. When such a settlement succeeds, this module keeps one row, and
 * GET /pactwright/exact-pacts pages through them so Pactwright Studio can index them.
 *
 * The facilitator does not validate the Pactwright fields and does not derive the pact id: it is a record
 * of the seller's claim beside the payer, payee, amount and transaction this facilitator itself settled.
 * Studio recomputes the id and checks the transfer on-chain before it shows anything (Pactwright ADR-026).
 * Recording is best effort and never affects the settlement.
 */

const PACT_ID = /^[0-9a-f]{64}$/;
/** The seller's `extra.pactwright`, as JSON, is capped: it is a record, not a document store. */
export const MAX_TERMS_BYTES = 8192;
export const MAX_PAGE = 200;

/**
 * The row to keep for a settlement, or null when there is none: not an exact settlement, not successful,
 * or no Pactwright pact id from the seller. Pure.
 */
export function exactPactRecord(requirements, result) {
  if (!requirements || requirements.scheme !== 'exact' || !result?.success || !result.transaction)
    return null;
  const terms = requirements.extra?.pactwright;
  if (!terms || typeof terms !== 'object') return null;
  const pactId = typeof terms.pactId === 'string' ? terms.pactId.toLowerCase() : '';
  if (!PACT_ID.test(pactId)) return null;
  const json = JSON.stringify(terms);
  if (Buffer.byteLength(json) > MAX_TERMS_BYTES) return null;
  return {
    pactId,
    network: requirements.network,
    payer: result.payer ?? null,
    payTo: requirements.payTo,
    asset: requirements.asset,
    amount: String(requirements.amount ?? requirements.maxAmountRequired ?? ''),
    txHash: result.transaction,
    pactwright: JSON.parse(json),
  };
}

export class MemoryExactPactStore {
  constructor() {
    this.rows = [];
    this.byPact = new Set();
  }

  async record(row) {
    if (this.byPact.has(row.pactId)) return false;
    this.byPact.add(row.pactId);
    this.rows.push({ ...row, cursor: this.rows.length + 1, recordedAt: new Date().toISOString() });
    return true;
  }

  async list({ after = 0, limit = 100 } = {}) {
    return this.rows.filter(r => r.cursor > after).slice(0, limit);
  }
}

/** Postgres-backed, through a pool that may appear later (the settlement store opens its pool lazily). */
export class PostgresExactPactStore {
  constructor(getPool) {
    this.getPool = getPool;
  }

  async record(row) {
    const pool = this.getPool();
    if (!pool) throw new Error('the settlement database is not available');
    const res = await pool.query(
      `INSERT INTO pactwright_exact_pacts (pact_id, network, payer, pay_to, asset, amount, tx_hash, pactwright)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (pact_id) DO NOTHING`,
      [
        row.pactId,
        row.network,
        row.payer,
        row.payTo,
        row.asset,
        row.amount,
        row.txHash,
        JSON.stringify(row.pactwright),
      ],
    );
    return res.rowCount > 0;
  }

  async list({ after = 0, limit = 100 } = {}) {
    const pool = this.getPool();
    if (!pool) throw new Error('the settlement database is not available');
    const res = await pool.query(
      `SELECT id, pact_id, network, payer, pay_to, asset, amount, tx_hash, pactwright, recorded_at
         FROM pactwright_exact_pacts WHERE id > $1 ORDER BY id LIMIT $2`,
      [after, limit],
    );
    return res.rows.map(r => ({
      cursor: Number(r.id),
      pactId: r.pact_id,
      network: r.network,
      payer: r.payer,
      payTo: r.pay_to,
      asset: r.asset,
      amount: r.amount,
      txHash: r.tx_hash,
      pactwright: r.pactwright,
      recordedAt: new Date(r.recorded_at).toISOString(),
    }));
  }
}

/** Postgres when the settlement store is Postgres-backed, memory otherwise. */
export function exactPactStoreFor(config, settlementStore) {
  if (config?.databaseUrl && settlementStore && 'pool' in settlementStore) {
    return new PostgresExactPactStore(() => settlementStore.pool);
  }
  return new MemoryExactPactStore();
}

/** Parses `after` and `limit`. Returns the values, or the problem. Pure. */
export function pageQuery(query = {}) {
  const after = query.after === undefined ? 0 : Number(query.after);
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isSafeInteger(after) || after < 0)
    return { error: 'after must be a whole number of 0 or more' };
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE)
    return { error: `limit must be from 1 to ${MAX_PAGE}` };
  return { after, limit };
}
