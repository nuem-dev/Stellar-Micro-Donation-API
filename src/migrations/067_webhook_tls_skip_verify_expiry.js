'use strict';

exports.name = '067_webhook_tls_skip_verify_expiry';

async function addColumnIfMissing(db, column, definition) {
  const columns = await db.query('PRAGMA table_info(webhooks)', []);
  if (!columns.some((entry) => entry.name === column)) {
    await db.run(`ALTER TABLE webhooks ADD COLUMN ${column} ${definition}`);
  }
}

exports.up = async (db) => {
  const tables = await db.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'webhooks'`,
    []
  );
  if (tables.length === 0) return;

  await addColumnIfMissing(db, 'tls_skip_verify', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'tls_skip_verify_until', 'TEXT');

  // Existing break-glass exceptions receive one final, bounded grace period.
  await db.run(`
    UPDATE webhooks
    SET tls_skip_verify_until = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days')
    WHERE tls_skip_verify = 1 AND tls_skip_verify_until IS NULL
  `);
  await db.run(`
    CREATE INDEX IF NOT EXISTS idx_webhooks_tls_skip_verify_until
    ON webhooks(tls_skip_verify, tls_skip_verify_until)
  `);
};

exports.down = async () => {
  // Forward-only: an expired TLS exception must never be restored by rollback.
};
