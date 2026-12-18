/**
 * Operator API for the dead-letter queue: view, replay, or discard poisoned
 * webhook messages (acceptance criterion: "Operator API allows manual replay
 * or deletion of messages").
 *
 * Registered from createApp only when a DeadLetterStore is supplied (Postgres
 * configured) — mirrors how webhooks/distributedLock are optional collaborators
 * threaded through `extras`. Every route requires a real API key
 * (requireApiKeyStrict, the same gate /usage uses) even in open mode: this
 * surface reads and mutates in-flight settlement notifications, which is not
 * data an unauthenticated caller should see or discard.
 */
import { attemptRedelivery } from './worker.js';

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} deps
 * @param {import('./store.js').DeadLetterStore} deps.dlq
 * @param {(record: object) => Promise<unknown>} deps.publish - redelivery function
 * @param {Function} deps.requireApiKeyStrict
 * @param {Function} deps.cors
 * @param {Function} deps.preflight
 * @param {Function} deps.audit
 * @param {object} deps.retryOptions - maxDlqAttempts/baseBackoffMs, passed through to a manual replay
 */
export function registerDlqRoutes(
  app,
  { dlq, publish, requireApiKeyStrict, cors, preflight, audit, retryOptions },
) {
  /**
   * GET /admin/dlq — list dead letters, newest first.
   * Query: status (pending|exhausted|resolved|discarded), limit, offset.
   */
  app.get(
    '/admin/dlq',
    { onRequest: cors('authenticated'), preHandler: requireApiKeyStrict },
    async (req, reply) => {
      const { status } = req.query;
      const VALID_STATUSES = new Set(['pending', 'exhausted', 'resolved', 'discarded']);
      let statuses = null;
      if (Array.isArray(status)) {
        if (status.length === 0 || status.some(s => !VALID_STATUSES.has(s))) {
          return reply.code(400).send({ error: 'invalid_request', reason: 'invalid_status' });
        }
        statuses = [...new Set(status)];
      } else if (status) {
        if (!VALID_STATUSES.has(status)) {
          return reply.code(400).send({ error: 'invalid_request', reason: 'invalid_status' });
        }
        statuses = [status];
      }

      // Clamp here as well as in the store so the reported pagination
      // describes the query that actually ran; the store's clamp stays the
      // backstop for direct callers.
      let limit = parseInt(req.query.limit, 10);
      if (isNaN(limit)) limit = 50;
      limit = Math.min(Math.max(1, limit), 200);
      let offset = parseInt(req.query.offset, 10);
      if (isNaN(offset)) offset = 0;
      offset = Math.max(0, offset);

      let result;
      if (!statuses || statuses.length === VALID_STATUSES.size) {
        result = await dlq.list({ status: null, limit, offset });
      } else if (statuses.length === 1) {
        result = await dlq.list({ status: statuses[0], limit, offset });
      } else {
        const fetchLimit = Math.min(offset + limit, 200);
        const partials = await Promise.all(
          statuses.map(s => dlq.list({ status: s, limit: fetchLimit, offset: 0 })),
        );
        const merged = partials.flatMap(p => p.items);
        merged.sort((a, b) => {
          const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
          const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
          if (tb !== ta) return tb - ta;
          return Number(b.id ?? 0) - Number(a.id ?? 0);
        });
        const total = partials.reduce((sum, p) => sum + p.total, 0);
        result = { items: merged.slice(offset, offset + limit), total };
      }
      return reply.send({
        ok: true,
        items: result.items,
        pagination: { limit, offset, total: result.total },
      });
    },
  );

  /** GET /admin/dlq/:id — a single dead letter. */
  app.get(
    '/admin/dlq/:id',
    { onRequest: cors('authenticated'), preHandler: requireApiKeyStrict },
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) {
        return reply.code(400).send({ error: 'invalid_request', reason: 'invalid_id' });
      }
      const row = await dlq.get(id);
      if (!row)
        return reply.code(404).send({ error: 'not_found', reason: 'dead_letter_not_found' });
      return reply.send({ ok: true, deadLetter: row });
    },
  );

  /**
   * POST /admin/dlq/:id/replay — immediate redelivery attempt, outside the
   * backoff schedule. Resolves synchronously so an operator sees the outcome
   * of the action they took rather than having to poll.
   */
  app.post(
    '/admin/dlq/:id/replay',
    { onRequest: cors('authenticated'), preHandler: requireApiKeyStrict },
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) {
        return reply.code(400).send({ error: 'invalid_request', reason: 'invalid_id' });
      }
      const row = await dlq.get(id);
      if (!row)
        return reply.code(404).send({ error: 'not_found', reason: 'dead_letter_not_found' });
      if (row.status === 'discarded') {
        return reply.code(409).send({ error: 'conflict', reason: 'already_discarded' });
      }
      if (row.status === 'resolved') {
        return reply.code(409).send({ error: 'conflict', reason: 'already_resolved' });
      }

      const result = await attemptRedelivery({ dlq, row, publish, retryOptions });
      audit('dlq_replay', {
        actor: req.keyId,
        dead_letter_id: id,
        message_id: row.message_id,
        outcome: result.delivered ? 'delivered' : 'failed',
      });

      if (result.delivered) {
        return reply.send({ ok: true, status: 'resolved' });
      }
      return reply.code(502).send({ ok: false, status: 'redelivery_failed', error: result.error });
    },
  );

  /** DELETE /admin/dlq/:id — permanently discard; never retried again. */
  app.delete(
    '/admin/dlq/:id',
    { onRequest: cors('authenticated'), preHandler: requireApiKeyStrict },
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) {
        return reply.code(400).send({ error: 'invalid_request', reason: 'invalid_id' });
      }
      const row = await dlq.get(id);
      if (!row)
        return reply.code(404).send({ error: 'not_found', reason: 'dead_letter_not_found' });

      await dlq.discard(id);
      audit('dlq_discard', { actor: req.keyId, dead_letter_id: id, message_id: row.message_id });
      return reply.send({ ok: true, status: 'discarded' });
    },
  );

  app.options(
    '/admin/dlq',
    { onRequest: cors('authenticated') },
    preflight('authenticated', 'GET, OPTIONS'),
  );
  app.options(
    '/admin/dlq/:id',
    { onRequest: cors('authenticated') },
    preflight('authenticated', 'GET, DELETE, OPTIONS'),
  );
  app.options(
    '/admin/dlq/:id/replay',
    { onRequest: cors('authenticated') },
    preflight('authenticated', 'POST, OPTIONS'),
  );
}
