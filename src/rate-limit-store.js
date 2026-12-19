/**
 * Rate-limit stores.
 *
 * Issue #94: move limiter state off per-process memory onto a shared store.
 * The limiter (src/rate-limit.js) reaches the buckets only through this
 * interface:
 *
 *   get(bucketId)                  -> { count, resetAt } | undefined
 *   increment(bucketId, amount, resetAtSec)
 *                                  -> { count, resetAt }   (atomic)
 *   sweep(nowSec)                  -> void
 *   close()                        -> void                 (optional)
 *
 * BACKEND CHOICE: Postgres, not Redis. Postgres is already provisioned in
 * docker-compose.yml (DATABASE_URL), so no second datastore enters the stack;
 * its UPSERT ... RETURNING gives an atomic read-modify-write; and a Postgres
 * row is never silently evicted. A fee counter is a value that must not be
 * lost on eviction — a Redis instance under memory pressure with a
 * maxmemory-policy like allkeys-lru would drop exactly the daily-fee bucket
 * this issue exists to make durable, re-creating the bug. If Redis is ever
 * introduced for this table it must be configured with noeviction and sized
 * accordingly.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * A BIGINT count as an exact integer: a Number while it is a safe integer
 * (every count a request bucket ever reaches, and every value the limiter
 * already handled), and a BigInt above 2^53 - 1, where a Number would round.
 *
 * The fee bucket holds a day of stroops and can pass 2^53 on a busy instance.
 * Reading it through Number() rounded it, so the ceiling check compared a
 * rounded count with the configured limit and could pass or refuse wrongly.
 * The type is chosen per value rather than always BigInt so the store's
 * shape stays `{ count, resetAt }` with a Number count for every bucket that
 * fits in one; the limiter does its arithmetic through exact helpers either
 * way (see src/rate-limit.js).
 *
 * node-postgres returns BIGINT as a decimal string, and a pool that parses
 * int8 returns a BigInt; both are read without going through a float.
 *
 * @param {string | number | bigint | null | undefined} raw
 * @returns {number | bigint}
 */
export function exactCount(raw) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') return raw;
  const value = typeof raw === 'bigint' ? raw : BigInt(String(raw).trim());
  return value <= MAX_SAFE && value >= -MAX_SAFE ? Number(value) : value;
}

/**
 * The default store: a plain Map in the process. A free testnet instance must
 * start with no database and no configuration; this is what makes that true,
 * and it is byte-for-byte the behaviour the service had before #94.
 *
 * THE FULL-MAP RULE (#894). `maxSize` is a soft target, not a hard cap. When an
 * increment leaves the map over it, buckets whose window has closed are dropped;
 * a bucket whose window is still open is NEVER dropped. A live bucket is a count
 * somebody is held to, and the daily fee bucket is the spend ceiling itself:
 * deleting it mid-window hands that caller a fresh allowance, which is the
 * unbounded sponsored spend this store's header says the design exists to
 * prevent. If every bucket is live the map simply grows past `maxSize` and logs
 * one warning per overflow, rather than failing the increment: the limiter
 * treats a failed increment as "count not recorded" (it degrades open on
 * records), which would lose the very count that matters. The map cannot grow
 * without bound: every bucket carries a window and leaves with it.
 */
export class MemoryStore {
  /**
   * @param {number} [maxSize] - soft target: above it, expired buckets are shed
   * @param {object} [options]
   * @param {(message: string) => void} [options.warn] - receives one line per
   *   overflow, never a bucket id (ids carry the caller's key id or address)
   */
  constructor(maxSize = 10000, { warn = message => console.warn(message) } = {}) {
    this.map = new Map();
    this.maxSize = maxSize;
    this.warn = warn;
    // After a shed that could not get under maxSize, skip further sheds until
    // the map has grown this far: a pass is O(n) and a full map of live buckets
    // would otherwise be walked on every increment.
    this._shedAgainAt = 0;
    this._overflowWarned = false;
  }

  async get(bucketId, nowSec) {
    const bucket = this.map.get(bucketId);
    if (!bucket || bucket.resetAt <= nowSec) return undefined;
    return { count: bucket.count, resetAt: bucket.resetAt };
  }

  /**
   * Atomic because Node runs this synchronously between awaits: two callers in
   * one process cannot interleave inside it. Cross-process atomicity is the
   * job of the shared stores below.
   */
  async increment(bucketId, amount, resetAtSec, nowSec) {
    let bucket = this.map.get(bucketId);
    if (!bucket || bucket.resetAt <= nowSec) {
      bucket = { count: 0, resetAt: resetAtSec };
      this.map.set(bucketId, bucket);
    }
    bucket.count += amount;

    if (this.map.size > this.maxSize) this._shed(nowSec);

    return { count: bucket.count, resetAt: bucket.resetAt };
  }

  /**
   * Drops buckets whose window has closed (or that have no finite window) and
   * keeps every other one. See THE FULL-MAP RULE above.
   */
  _shed(nowSec) {
    if (this.map.size < this._shedAgainAt) return;
    for (const [id, bucket] of this.map.entries()) {
      if (!Number.isFinite(bucket.resetAt) || bucket.resetAt <= nowSec) this.map.delete(id);
    }
    if (this.map.size <= this.maxSize) {
      this._shedAgainAt = 0;
      this._overflowWarned = false;
      return;
    }
    // Proportional to the map, so a scan is paid for by the 10% of growth that follows it.
    this._shedAgainAt = this.map.size + Math.max(1, Math.ceil(this.map.size * 0.1));
    if (!this._overflowWarned) {
      this._overflowWarned = true;
      this.warn(
        `[RateLimit] in-process store holds ${this.map.size} live buckets, over its target of ` +
          `${this.maxSize}; keeping all of them (a live bucket is never evicted). Use ` +
          'RATE_LIMIT_STORE=postgres if this is sustained.',
      );
    }
  }

  async sweep(nowSec) {
    for (const [id, bucket] of this.map.entries()) {
      // Defensive: evict buckets without finite resetAt (malformed entries)
      if (!Number.isFinite(bucket.resetAt) || bucket.resetAt <= nowSec) {
        this.map.delete(id);
      }
    }
  }
}

/**
 * Shared store backed by Postgres.
 *
 * Every write is a single-statement upsert, so n replicas incrementing the
 * same window lose no counts — the read-modify-write happens inside the
 * database, not in Node.
 *
 * `pool` is injectable so tests can exercise the statement semantics without a
 * live server; production passes a connectionString.
 */
export class PostgresStore {
  constructor({ connectionString, pool } = {}) {
    const { Pool } = require('pg');
    this._ownsPool = !pool;
    this.pool =
      pool ??
      new Pool({
        connectionString,
        // Bounded so an unreachable store fails requests fast (the limiter's
        // degrade path, see rate-limit.js) instead of hanging them.
        connectionTimeoutMillis: 3000,
      });
    this.ready = this._ensureTable();
  }

  async _ensureTable() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS rate_limit_buckets (
        bucket_id TEXT PRIMARY KEY,
        count     BIGINT NOT NULL DEFAULT 0,
        reset_at  BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset_at
      ON rate_limit_buckets(reset_at)
    `);
  }

  async _awaitReady() {
    await this.ready;
  }

  async get(bucketId, nowSec) {
    await this._awaitReady();
    const { rows } = await this.pool.query(
      'SELECT count, reset_at FROM rate_limit_buckets WHERE bucket_id = $1 AND reset_at > $2',
      [bucketId, nowSec],
    );
    if (rows.length === 0) return undefined;
    return {
      count: exactCount(rows[0].count),
      resetAt: Number(rows[0].reset_at ?? rows[0].resetAt),
    };
  }

  /**
   * Atomic increment-with-expiry. One statement does all of it: insert a fresh
   * bucket, or add to a live one, or restart a window whose row has expired —
   * the CASE guard means an old row reused after its window rolled over starts
   * from zero rather than accumulating onto last window's count.
   */
  async increment(bucketId, amount, resetAtSec, nowSec) {
    await this._awaitReady();
    const { rows } = await this.pool.query(
      `INSERT INTO rate_limit_buckets (bucket_id, count, reset_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (bucket_id) DO UPDATE SET
         count = CASE WHEN rate_limit_buckets.reset_at > $4
                      THEN rate_limit_buckets.count + $2
                      ELSE $2 END,
         reset_at = $3
       RETURNING count, reset_at`,
      [bucketId, amount, resetAtSec, nowSec],
    );
    return {
      count: exactCount(rows[0].count),
      resetAt: Number(rows[0].reset_at ?? rows[0].resetAt),
    };
  }

  /** Expired windows are dead weight; called opportunistically by the limiter. */
  async sweep(nowSec) {
    await this._awaitReady();
    // Defensive: also delete rows with NULL or non-finite reset_at
    await this.pool.query(
      'DELETE FROM rate_limit_buckets WHERE reset_at IS NULL OR reset_at <= $1',
      [nowSec],
    );
  }

  async close() {
    if (this._ownsPool) await this.pool.end();
  }
}

/**
 * Picks the store from the environment.
 *
 * RATE_LIMIT_STORE is deliberately absent by default: unset or 'memory' means
 * exactly today's behaviour, with nothing new to configure or run. Only an
 * explicit 'postgres' switches to the shared store.
 *
 * Returns null (meaning "caller should use MemoryStore") when postgres was
 * requested but no DATABASE_URL exists — that is a boot-time configuration
 * error and the caller should refuse to start rather than silently shard the
 * counters per process again.
 */
export function createRateLimitStore(env = process.env, opts = {}) {
  // Accept either the legacy numeric maxSize (memory-store sizing) or an
  // options object carrying a shared (Vault-managed) pool (#127).
  const { maxSize = 10000, pool } = typeof opts === 'number' ? { maxSize: opts } : opts;
  const kind = env.RATE_LIMIT_STORE || 'memory';
  if (kind === 'memory') return new MemoryStore(maxSize);
  if (kind === 'postgres') {
    if (!env.DATABASE_URL) {
      throw new Error(
        'RATE_LIMIT_STORE=postgres requires DATABASE_URL. ' +
          'Refusing to fall back to per-process memory: that would silently double every limit at 2 replicas.',
      );
    }
    // pool is a shared (Vault-managed) pool when #127 is configured; absent
    // means build one from the connection string as before.
    return new PostgresStore({ connectionString: env.DATABASE_URL, pool });
  }
  throw new Error(`Unknown RATE_LIMIT_STORE '${kind}' (expected 'memory' or 'postgres').`);
}
