const logger = require('../utils/logger');

function generateReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

async function columnExists(db, table, name) {
  const row = await db.one(
    `SELECT 1 AS ok
     FROM sys.columns c
     INNER JOIN sys.tables t ON c.object_id = t.object_id
     INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
     WHERE s.name = 'dbo' AND t.name = ? AND c.name = ?`,
    [table, name],
  );
  return Boolean(row);
}

async function addColumnIfMissing(db, table, name, typeSql) {
  try {
    if (await columnExists(db, table, name)) {
      logger.debug('MIGRATIONS', `Column ${name} already exists in ${table}`);
      return;
    }
    await db.execQuiet(`ALTER TABLE dbo.${table} ADD ${name} ${typeSql}`);
    logger.info('MIGRATIONS', `Added column ${name} to ${table}`);
  } catch (error) {
    logger.error('MIGRATIONS', `Error adding column ${name} to ${table}: ${error.message}`);
  }
}

/**
 * Light idempotent hygiene for SQL Server after schema.sql.
 * One-time Turso backfills / DROP COLUMN / SQLite DDL removed — final schema lives in schema.sql.
 */
async function initializeNewTables(db) {
  logger.info('MIGRATIONS', 'Running SQL Server post-schema hygiene');

  // Future-safe column guards (no-ops when schema.sql already applied)
  await addColumnIfMissing(db, 'link_queue', 'chat_id', 'BIGINT NULL');
  await addColumnIfMissing(db, 'link_queue', 'message_id', 'BIGINT NULL');
  await addColumnIfMissing(db, 'users', 'infinite_links', 'INT NOT NULL CONSTRAINT DF_users_infinite_links_mig DEFAULT 0');
  await addColumnIfMissing(db, 'users', 'uc_balance', 'INT NOT NULL CONSTRAINT DF_users_uc_balance_mig DEFAULT 0');
  await addColumnIfMissing(db, 'users', 'auto_uc_collect', 'INT NOT NULL CONSTRAINT DF_users_auto_uc_collect_mig DEFAULT 0');
  await addColumnIfMissing(db, 'users', 'telegram_unreachable', 'INT NOT NULL CONSTRAINT DF_users_telegram_unreachable_mig DEFAULT 0');
  await addColumnIfMissing(db, 'users', 'is_vip', 'INT NOT NULL CONSTRAINT DF_users_is_vip_mig DEFAULT 0');
  await addColumnIfMissing(db, 'users', 'infinite_links_until', 'DATETIME2 NULL');
  await addColumnIfMissing(db, 'users', 'vip_unpaid_links', 'INT NOT NULL CONSTRAINT DF_users_vip_unpaid_links_mig DEFAULT 0');
  await addColumnIfMissing(db, 'users', 'vip_paid_links', 'INT NOT NULL CONSTRAINT DF_users_vip_paid_links_mig DEFAULT 0');
  await addColumnIfMissing(db, 'packages', 'package_type', "NVARCHAR(32) NOT NULL CONSTRAINT DF_packages_package_type_mig DEFAULT N'links'");
  await addColumnIfMissing(db, 'packages', 'duration_minutes', 'INT NULL');
  await addColumnIfMissing(db, 'link_queue', 'account_name', 'NVARCHAR(256) NULL');
  await addColumnIfMissing(db, 'link_queue', 'provide_openid', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'link_queue', 'customer_player_id', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'link_queue', 'mp_help_id', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'link_queue', 'uc_collected', 'INT NOT NULL CONSTRAINT DF_link_queue_uc_collected_mig DEFAULT 0');
  await addColumnIfMissing(db, 'link_queue', 'uc_collect_status', 'NVARCHAR(32) NULL');
  await addColumnIfMissing(db, 'link_queue', 'free_trial_link', 'INT NOT NULL CONSTRAINT DF_link_queue_free_trial_link_mig DEFAULT 0');
  await addColumnIfMissing(db, 'link_queue', 'free_trial_run_id', 'BIGINT NULL');
  await addColumnIfMissing(db, 'accounts', 'midas_appid', 'NVARCHAR(64) NULL');
  await addColumnIfMissing(db, 'accounts', 'openid', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'accounts', 'player_id', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'accounts', 'midas_uid', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'accounts', 'pf', 'NVARCHAR(256) NULL');
  await addColumnIfMissing(db, 'accounts', 'zoneid', 'NVARCHAR(32) NULL');
  await addColumnIfMissing(db, 'gearup_pins', 'acquisition_cost_usd', 'DECIMAL(18,4) NULL');
  await addColumnIfMissing(db, 'gearup_pins', 'import_batch_id', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'gearup_pins', 'origin', 'NVARCHAR(16) NULL');
  await addColumnIfMissing(db, 'gearup_pins', 'import_status', "NVARCHAR(32) NOT NULL CONSTRAINT DF_gearup_pins_import_status_mig DEFAULT N'active'");
  await addColumnIfMissing(db, 'gearup_pins', 'manual_claim_operation_id', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'gearup_pins', 'manual_claim_order_id', 'NVARCHAR(128) NULL');
  await addColumnIfMissing(db, 'gearup_pins', 'restored_at', 'DATETIME2 NULL');
  await addColumnIfMissing(db, 'gearup_packages', 'package_version', 'INT NOT NULL CONSTRAINT DF_gearup_packages_version_mig DEFAULT 1');

  // These tables are deliberately created without customer-event history:
  // migration must never backfill old deposits or purchases.
  await db.execQuiet(`
IF OBJECT_ID(N'dbo.integration_events', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.integration_events (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    event_kind NVARCHAR(40) NOT NULL,
    source_id NVARCHAR(128) NOT NULL,
    currency NVARCHAR(8) NOT NULL,
    amount DECIMAL(18,4) NOT NULL,
    package_id BIGINT NULL,
    quantity INT NULL,
    completed_at DATETIME2(7) NOT NULL,
    CONSTRAINT UQ_integration_events_source UNIQUE (event_kind, source_id)
  );
END
IF OBJECT_ID(N'dbo.integration_contract', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.integration_contract (
    component NVARCHAR(32) NOT NULL PRIMARY KEY,
    version INT NOT NULL,
    ready BIT NOT NULL
  );
END
IF OBJECT_ID(N'dbo.gearup_operation_results', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.gearup_operation_results (
    operation_id NVARCHAR(128) NOT NULL PRIMARY KEY,
    operation_kind NVARCHAR(40) NOT NULL,
    result_json NVARCHAR(MAX) NOT NULL,
    created_at DATETIME2(7) NOT NULL CONSTRAINT DF_gearup_operation_results_created_at_mig DEFAULT SYSUTCDATETIME()
  );
END
IF OBJECT_ID(N'dbo.gearup_admin_events', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.gearup_admin_events (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    operation_id NVARCHAR(128) NOT NULL,
    event_kind NVARCHAR(40) NOT NULL,
    source_id NVARCHAR(128) NOT NULL,
    package_id BIGINT NULL,
    package_name NVARCHAR(255) NULL,
    price_usd DECIMAL(18,4) NULL,
    price_egp DECIMAL(18,4) NULL,
    accepted_pin_ids_json NVARCHAR(MAX) NULL,
    accepted_quantity INT NULL,
    acquisition_cost_usd DECIMAL(18,4) NULL,
    accepted_total_usd DECIMAL(18,4) NULL,
    created_at DATETIME2(7) NOT NULL,
    CONSTRAINT UQ_gearup_admin_events_operation UNIQUE (operation_id),
    CONSTRAINT UQ_gearup_admin_events_source UNIQUE (event_kind, source_id)
  );
END`);
  await db.execQuiet(`
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_gearup_pins_origin')
  ALTER TABLE dbo.gearup_pins ADD CONSTRAINT CK_gearup_pins_origin CHECK (origin IS NULL OR origin IN (N'BotAdmin', N'MoneyTracker'));
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_gearup_pins_import_status')
  ALTER TABLE dbo.gearup_pins ADD CONSTRAINT CK_gearup_pins_import_status CHECK (import_status IN (N'active', N'pending_expense'));
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_gearup_pins_acquisition_cost')
  ALTER TABLE dbo.gearup_pins ADD CONSTRAINT CK_gearup_pins_acquisition_cost CHECK (acquisition_cost_usd IS NULL OR acquisition_cost_usd > 0);
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_kind')
  ALTER TABLE dbo.integration_events ADD CONSTRAINT CK_integration_events_kind CHECK (event_kind IN (N'DepositCredited', N'GearUpPurchased'));
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_currency')
  ALTER TABLE dbo.integration_events ADD CONSTRAINT CK_integration_events_currency CHECK (currency IN (N'USD', N'EGP'));
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_amount')
  ALTER TABLE dbo.integration_events ADD CONSTRAINT CK_integration_events_amount CHECK (amount >= 0);
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_fields')
  ALTER TABLE dbo.integration_events ADD CONSTRAINT CK_integration_events_fields CHECK (
    (event_kind = N'DepositCredited' AND package_id IS NULL AND quantity IS NULL)
    OR (event_kind = N'GearUpPurchased' AND package_id IS NOT NULL AND quantity IS NOT NULL AND quantity > 0)
  );
-- Bot statistics plan §6: widen the two checks above to admit the
-- LinkPurchased kind (package_id required, quantity >= 0; 0 = timed-infinity
-- pack). The field-shape constraint also exists under the schema.sql name
-- CK_integration_events_purchase_fields on some databases, so drop whichever
-- names exist and re-create one canonical CK_integration_events_fields.
-- Guarded drop/re-create: idempotent, safe on every boot.
IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_kind' AND parent_object_id = OBJECT_ID(N'dbo.integration_events'))
  ALTER TABLE dbo.integration_events DROP CONSTRAINT CK_integration_events_kind;
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_kind')
  ALTER TABLE dbo.integration_events ADD CONSTRAINT CK_integration_events_kind CHECK (event_kind IN (N'DepositCredited', N'GearUpPurchased', N'LinkPurchased'));
IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_purchase_fields' AND parent_object_id = OBJECT_ID(N'dbo.integration_events'))
  ALTER TABLE dbo.integration_events DROP CONSTRAINT CK_integration_events_purchase_fields;
IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_fields' AND parent_object_id = OBJECT_ID(N'dbo.integration_events'))
  ALTER TABLE dbo.integration_events DROP CONSTRAINT CK_integration_events_fields;
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_integration_events_fields')
  ALTER TABLE dbo.integration_events ADD CONSTRAINT CK_integration_events_fields CHECK (
    (event_kind = N'DepositCredited' AND package_id IS NULL AND quantity IS NULL)
    OR (event_kind = N'GearUpPurchased' AND package_id IS NOT NULL AND quantity IS NOT NULL AND quantity > 0)
    OR (event_kind = N'LinkPurchased' AND package_id IS NOT NULL AND quantity IS NOT NULL AND quantity >= 0)
  );
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_integration_events_id' AND object_id = OBJECT_ID(N'dbo.integration_events'))
  CREATE INDEX idx_integration_events_id ON dbo.integration_events(id);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_gearup_admin_events_id' AND object_id = OBJECT_ID(N'dbo.gearup_admin_events'))
  CREATE INDEX idx_gearup_admin_events_id ON dbo.gearup_admin_events(id);`);

  try {
    await db.execQuiet(`
IF OBJECT_ID(N'dbo.vip_applications', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.vip_applications (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    status NVARCHAR(32) NOT NULL CONSTRAINT DF_vip_applications_status_mig DEFAULT N'pending',
    created_at DATETIME2 NOT NULL CONSTRAINT DF_vip_applications_created_at_mig DEFAULT SYSUTCDATETIME(),
    resolved_at DATETIME2 NULL,
    resolved_by_telegram_id NVARCHAR(64) NULL,
    CONSTRAINT FK_vip_applications_user_mig FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END`);
    await db.execQuiet(
      `IF NOT EXISTS (SELECT 1 FROM dbo.integration_contract WHERE component = N'MoneyTrackerGearUp')
         INSERT INTO dbo.integration_contract (component, version, ready) VALUES (N'MoneyTrackerGearUp', 1, 0)`,
    );
    logger.info('MIGRATIONS', 'Ensured vip_applications table exists');
  } catch (error) {
    logger.warn('MIGRATIONS', `vip_applications ensure warn: ${error.message}`);
  }

  try {
    await db.execQuiet(`
IF OBJECT_ID(N'dbo.free_trial_runs', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.free_trial_runs (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    started_at DATETIME2 NOT NULL CONSTRAINT DF_free_trial_runs_started_at_mig DEFAULT SYSUTCDATETIME(),
    ends_at DATETIME2 NULL,
    ended_at DATETIME2 NULL,
    link_limit INT NOT NULL CONSTRAINT DF_free_trial_runs_link_limit_mig DEFAULT 0,
    ended_reason NVARCHAR(64) NULL
  );
END`);
    logger.info('MIGRATIONS', 'Ensured free_trial_runs table exists');
  } catch (error) {
    logger.warn('MIGRATIONS', `free_trial_runs ensure warn: ${error.message}`);
  }

  const pricePerLinkExists = await db.one('SELECT value FROM settings WHERE [key] = ?', ['price_per_link_usd']);
  if (!pricePerLinkExists) {
    await db.exec('INSERT INTO settings ([key], value) VALUES (?, ?)', ['price_per_link_usd', '1']);
    logger.info('MIGRATIONS', 'Added price_per_link_usd setting with default value 1');
  }

  const pricePerLinkEgpExists = await db.one('SELECT value FROM settings WHERE [key] = ?', ['price_per_link_egp']);
  if (!pricePerLinkEgpExists) {
    await db.exec('INSERT INTO settings ([key], value) VALUES (?, ?)', ['price_per_link_egp', '50']);
    logger.info('MIGRATIONS', 'Added price_per_link_egp setting with default value 50');
  }

  const usdToEgpRateExists = await db.one('SELECT value FROM settings WHERE [key] = ?', ['usd_to_egp_rate']);
  if (usdToEgpRateExists) {
    await db.exec('DELETE FROM settings WHERE [key] = ?', ['usd_to_egp_rate']);
    logger.info('MIGRATIONS', 'Removed usd_to_egp_rate setting');
  }

  const packagesWithEgp = await db.all(
    "SELECT id, price, links_count, free_links FROM packages WHERE active = 1 AND price_egp = 0 AND (package_type IS NULL OR package_type = 'links')",
  );
  if (packagesWithEgp.length > 0) {
    const pricePerLinkEgp = parseFloat(
      (await db.one('SELECT value FROM settings WHERE [key] = ?', ['price_per_link_egp']))?.value || '50',
    );
    for (const pkg of packagesWithEgp) {
      const priceEgp = pkg.links_count * pricePerLinkEgp;
      await db.exec('UPDATE packages SET price_egp = ? WHERE id = ?', [priceEgp, pkg.id]);
    }
    logger.info('MIGRATIONS', `Recalculated price_egp for ${packagesWithEgp.length} packages`);
  }

  const usersWithoutCode = await db.all(
    "SELECT id FROM users WHERE referral_code IS NULL OR referral_code = ''",
  );
  for (const row of usersWithoutCode || []) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = generateReferralCode();
      try {
        await db.exec(
          "UPDATE users SET referral_code = ? WHERE id = ? AND (referral_code IS NULL OR referral_code = '')",
          [code, row.id],
        );
        break;
      } catch (error) {
        if (!String(error.message || '').toLowerCase().includes('unique')) {
          logger.error('MIGRATIONS', `Backfill referral code failed for user ${row.id}: ${error.message}`);
          break;
        }
      }
    }
  }
  if (usersWithoutCode?.length) {
    logger.info('MIGRATIONS', `Backfilled referral codes for ${usersWithoutCode.length} users`);
  }

  try {
    const result = await db.exec(
      'UPDATE accounts SET login_fail_count = 0 WHERE login_fail_count IS NULL',
    );
    const changes = Number(result?.changes || 0);
    if (changes > 0) {
      logger.info('MIGRATIONS', `Normalized ${changes} account(s) with NULL login_fail_count → 0`);
    }
  } catch (error) {
    logger.warn('MIGRATIONS', `login_fail_count NULL normalize warn: ${error.message}`);
  }

  // Two-phase visits: old completed-at-30 rows become partial so second half can run
  try {
    const queueResult = await db.exec(
      `UPDATE link_queue
       SET status = 'partial',
           target_visits = 60,
           required_visits = 60,
           remaining_visits = CASE
             WHEN COALESCE(completed_visits, 0) >= 60 THEN 0
             ELSE 60 - COALESCE(completed_visits, 0)
           END
       WHERE status = 'completed' AND COALESCE(completed_visits, 0) < 60`,
    );
    const queueChanges = Number(queueResult?.changes || 0);
    if (queueChanges > 0) {
      logger.info(
        'MIGRATIONS',
        `Migrated ${queueChanges} link_queue row(s) from completed(<60) → partial`,
      );
    }
  } catch (error) {
    logger.warn('MIGRATIONS', `link_queue partial migrate warn: ${error.message}`);
  }

  try {
    const usageResult = await db.exec(
      `UPDATE link_usage_detailed
       SET status = 'partial',
           required_visits = 60,
           remaining_visits = CASE
             WHEN COALESCE(completed_visits, visits_completed, 0) >= 60 THEN 0
             ELSE 60 - COALESCE(completed_visits, visits_completed, 0)
           END
       WHERE status = 'completed'
         AND COALESCE(completed_visits, visits_completed, 0) < 60`,
    );
    const usageChanges = Number(usageResult?.changes || 0);
    if (usageChanges > 0) {
      logger.info(
        'MIGRATIONS',
        `Migrated ${usageChanges} link_usage_detailed row(s) from completed(<60) → partial`,
      );
    }
  } catch (error) {
    logger.warn('MIGRATIONS', `link_usage_detailed partial migrate warn: ${error.message}`);
  }

  // Player-ID fetch queue (idempotent create for existing DBs)
  try {
    await db.execQuiet(`
IF OBJECT_ID(N'dbo.link_fetch_queue', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.link_fetch_queue (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    player_id NVARCHAR(128) NOT NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_link_fetch_queue_status DEFAULT N'pending',
    fail_reason NVARCHAR(128) NULL,
    fetched_link_url NVARCHAR(900) NULL,
    link_queue_id BIGINT NULL,
    charac_name NVARCHAR(256) NULL,
    skip_decrement INT NOT NULL CONSTRAINT DF_link_fetch_queue_skip_decrement DEFAULT 0,
    chat_id BIGINT NULL,
    message_id BIGINT NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_link_fetch_queue_created_at DEFAULT SYSUTCDATETIME(),
    started_at DATETIME2 NULL,
    completed_at DATETIME2 NULL,
    CONSTRAINT FK_link_fetch_queue_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END`);
    await db.execQuiet(`
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_fetch_queue_user' AND object_id = OBJECT_ID(N'dbo.link_fetch_queue'))
  CREATE INDEX idx_link_fetch_queue_user ON dbo.link_fetch_queue(user_id)`);
    await db.execQuiet(`
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_fetch_queue_status_created' AND object_id = OBJECT_ID(N'dbo.link_fetch_queue'))
  CREATE INDEX idx_link_fetch_queue_status_created ON dbo.link_fetch_queue(status, created_at)`);
    logger.info('MIGRATIONS', 'Ensured link_fetch_queue table');
  } catch (error) {
    logger.warn('MIGRATIONS', `link_fetch_queue ensure warn: ${error.message}`);
  }

  try {
    const backfill = await db.exec(
      `UPDATE link_queue
       SET free_trial_link = 1
       WHERE skip_decrement = 1
         AND COALESCE(free_trial_link, 0) = 0`,
    );
    const n = Number(backfill?.changes || 0);
    if (n > 0) {
      logger.info('MIGRATIONS', `Backfilled free_trial_link on ${n} link_queue row(s)`);
    }
  } catch (error) {
    logger.warn('MIGRATIONS', `free_trial_link backfill warn: ${error.message}`);
  }

  logger.info('MIGRATIONS', 'SQL Server post-schema hygiene complete');
}

module.exports = { initializeNewTables };
