'use strict';

const log = require('../utils/log');

exports.name = '009_add_deleted_at_to_users';

exports.up = async (db) => {
  try {
    const columns = await db.all(
      "PRAGMA table_info(users)"
    );
    
    const hasDeletedAt = columns.some(col => col.name === 'deleted_at');
    
    if (!hasDeletedAt) {
      await db.run(
        `ALTER TABLE users ADD COLUMN deleted_at DATETIME DEFAULT NULL`
      );
      log.info('MIGRATION', 'Added deleted_at column to users table');
    } else {
      log.info('MIGRATION', 'deleted_at column already exists on users table');
    }
  } catch (error) {
    log.error('MIGRATION', '009_add_deleted_at_to_users failed', { error: error.message });
    throw error;
  }
};

exports.down = async (db) => {
  log.warn('MIGRATION', 'Rollback not supported for this migration (SQLite limitation)');
};
