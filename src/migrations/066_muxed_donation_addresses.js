'use strict';

exports.name = '066_muxed_donation_addresses';

async function addColumnIfMissing(db, table, column, definition) {
  const columns = await db.query(`PRAGMA table_info(${table})`, []);
  if (!columns.some((entry) => entry.name === column)) {
    await db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

exports.up = async (db) => {
  await addColumnIfMissing(db, 'donations_store', 'donor_muxed_id', 'TEXT');
  await addColumnIfMissing(db, 'donations_store', 'recipient_muxed_id', 'TEXT');
  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_donations_store_donor_muxed
    ON donations_store(donor, donor_muxed_id)
  `);
  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_donations_store_recipient_muxed
    ON donations_store(recipient, recipient_muxed_id)
  `);
};

exports.down = async () => {
  // Forward-only: muxed IDs are part of persisted donation identity.
};
