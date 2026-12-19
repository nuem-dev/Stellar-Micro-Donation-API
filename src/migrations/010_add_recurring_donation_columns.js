'use strict';

const log = require('../utils/log');

exports.name = '010_add_recurring_donation_columns';

exports.up = async (db) => {
  try {
    const columns = await db.all(
      "PRAGMA table_info(recurring_donations)"
    );
    
    const columnNames = columns.map(col => col.name);
    const missingColumns = [
      'customIntervalDays',
      'maxExecutions',
      'webhookUrl',
      'failureCount',
      'lastExecutionDate'
    ].filter(col => !columnNames.includes(col));

    for (const col of missingColumns) {
      let columnDef = '';
      switch (col) {
        case 'customIntervalDays':
          columnDef = 'INTEGER DEFAULT NULL';
          break;
        case 'maxExecutions':
          columnDef = 'INTEGER DEFAULT NULL';
          break;
        case 'webhookUrl':
          columnDef = 'TEXT DEFAULT NULL';
          break;
        case 'failureCount':
          columnDef = 'INTEGER DEFAULT 0';
          break;
        case 'lastExecutionDate':
          columnDef = 'DATETIME DEFAULT NULL';
          break;
      }

      await db.run(
        `ALTER TABLE recurring_donations ADD COLUMN ${col} ${columnDef}`
      );
      log.info('MIGRATION', `Added ${col} column to recurring_donations table`);
    }

    if (missingColumns.length === 0) {
      log.info('MIGRATION', 'All required columns already exist on recurring_donations table');
    }
  } catch (error) {
    log.error('MIGRATION', '010_add_recurring_donation_columns failed', { error: error.message });
    throw error;
  }
};

exports.down = async (db) => {
  log.warn('MIGRATION', 'Rollback not supported for this migration (SQLite limitation)');
};
