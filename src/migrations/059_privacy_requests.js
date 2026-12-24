/**
 * Migration 059: Create privacy_requests table
 *
 * Records GDPR / privacy requests (data export and pseudonymisation) for
 * auditability. Each row captures who requested what, for which donor
 * identifier hash, and when it was completed.
 */

exports.up = async function (knex) {
  const hasTable = await knex.schema.hasTable('privacy_requests');
  if (hasTable) {
    return;
  }

  await knex.schema.createTable('privacy_requests', (table) => {
    table.increments('id').primary();
    table.string('donor_identifier_hash', 128).notNullable();
    table.string('request_type', 32).notNullable(); // 'export' | 'pseudonymise'
    table.string('status', 32).notNullable().defaultTo('pending'); // 'pending' | 'completed' | 'failed'
    table.string('requested_by', 255).nullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('completed_at').nullable();
    table.text('details').nullable();

    table.index(['donor_identifier_hash'], 'idx_privacy_requests_donor_hash');
    table.index(['created_at'], 'idx_privacy_requests_created_at');
  });
};

exports.down = async function (knex) {
  const hasTable = await knex.schema.hasTable('privacy_requests');
  if (hasTable) {
    await knex.schema.dropTable('privacy_requests');
  }
};