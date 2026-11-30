const fs = require('fs');
const path = require('path');
const { getDatabase } = require('./db');
const logger = require('../utils/logger');

const SKIPPABLE_SQL_NUMBERS = new Set([
  2714, // There is already an object named...
  1913, // The operation failed because an index or statistics with name... already exists
  1911, // Column name does not exist in the target table / duplicate
  2705, // Column names in each table must be unique
  1750, // Could not create constraint or index
  2627, // Unique constraint violation (seed races)
  2601, // Cannot insert duplicate key row
]);

function isSkippableMigrationError(error) {
  const number = Number(error?.number || error?.originalError?.info?.number || 0);
  const msg = String(error?.message || '').toLowerCase();

  if (SKIPPABLE_SQL_NUMBERS.has(number)) return true;

  return (
    msg.includes('already an object named') ||
    msg.includes('already exists') ||
    msg.includes('duplicate column') ||
    msg.includes('duplicate key') ||
    msg.includes('there is already an index')
  );
}

/**
 * Split schema.sql on GO batch separators (T-SQL).
 */
function splitSqlBatches(schema) {
  return schema
    .split(/^\s*GO\s*$/gim)
    .map((batch) =>
      batch
        .split('\n')
        .filter((line) => !/^\s*--/.test(line))
        .join('\n')
        .trim(),
    )
    .filter((batch) => batch.length > 0);
}

async function runMigrations() {
  try {
    const db = getDatabase();

    if (!db.ready) {
      await db.initialize();
    }

    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf8');
    const batches = splitSqlBatches(schema);

    for (const batch of batches) {
      try {
        await db.execQuiet(batch);
      } catch (error) {
        if (isSkippableMigrationError(error)) {
          logger.warn('MIGRATIONS', `Skipping schema batch: ${error.message}`);
          continue;
        }
        throw error;
      }
    }
    logger.info('MIGRATIONS', 'Database schema initialized');

    const packageCount = await db.one('SELECT COUNT(*) as count FROM packages');
    if (Number(packageCount?.count || 0) === 0) {
      await db.exec('INSERT INTO packages (name, links_count, price, active) VALUES (?, ?, ?, ?)', ['Starter', 5, 5.0, 1]);
      await db.exec('INSERT INTO packages (name, links_count, price, active) VALUES (?, ?, ?, ?)', ['Standard', 50, 20.0, 1]);
      await db.exec('INSERT INTO packages (name, links_count, price, active) VALUES (?, ?, ?, ?)', ['Premium', 100, 40.0, 1]);
      logger.info('MIGRATIONS', 'Default packages seeded');
    }

    const settingsKeys = [
      'binance_id',
      'bybit_id',
      'trc20_address',
      'bep20_address',
      'vodafone_number',
      'welcome_text',
      'binance_api_key',
      'binance_api_secret',
      'bybit_api_key',
      'bybit_api_secret',
      'price_per_link_egp',
      'free_trial_enabled',
      'free_trial_expiry',
      'free_trial_started_at',
      'free_trial_links',
      'contact_admin_username',
      'price_per_link_usd',
      'maintina',
    ];
    for (const key of settingsKeys) {
      const exists = await db.one('SELECT value FROM settings WHERE [key] = ?', [key]);
      if (!exists) {
        let value = '';
        if (key === 'welcome_text') {
          value = 'Welcome to our MediasBuy Bot! Send links to be visited by our network.';
        } else if (key === 'price_per_link_egp') {
          value = '50';
        } else if (key.includes('api_key') || key.includes('api_secret')) {
          value = 'not_set';
        } else if (key === 'free_trial_enabled') {
          value = '0';
        } else if (key === 'free_trial_links') {
          value = '1';
        } else if (key === 'price_per_link_usd') {
          value = '1';
        } else if (key === 'maintina') {
          value = 'off';
        }
        await db.exec('INSERT INTO settings ([key], value) VALUES (?, ?)', [key, value]);
      }
    }
    logger.info('MIGRATIONS', 'Default settings seeded');
  } catch (error) {
    logger.error('MIGRATIONS', `Error running migrations: ${error.message}`);
    throw error;
  }
}

module.exports = { runMigrations, splitSqlBatches, isSkippableMigrationError };
