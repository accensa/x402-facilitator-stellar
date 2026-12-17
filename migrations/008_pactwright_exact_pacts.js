/**
 * 008: Pactwright exact-refund pacts (src/pactwright/exact-pacts.js).
 *
 * One row per successful `exact` settlement whose requirement carried a Pactwright pact id from the
 * seller. `id` is the paging cursor for GET /pactwright/exact-pacts; `pact_id` is unique, so a replayed
 * settlement records nothing twice. `pactwright` is the seller's `extra.pactwright`, as given.
 */

export const up = pgm => {
  pgm.createTable('pactwright_exact_pacts', {
    id: 'id',
    pact_id: { type: 'TEXT', notNull: true, unique: true },
    network: { type: 'TEXT', notNull: true },
    payer: { type: 'TEXT' },
    pay_to: { type: 'TEXT', notNull: true },
    asset: { type: 'TEXT', notNull: true },
    amount: { type: 'TEXT', notNull: true },
    tx_hash: { type: 'TEXT', notNull: true },
    pactwright: { type: 'JSONB', notNull: true },
    recorded_at: { type: 'TIMESTAMPTZ', notNull: true, default: pgm.func('now()') },
  });
};

export const down = pgm => {
  pgm.dropTable('pactwright_exact_pacts');
};
