const sql = require('mssql');
const logger = require('../utils/logger');

/**
 * Convert `?` placeholders to `@p0`, `@p1`, … for tedious/mssql.
 */
function bindParams(request, sqlText, params = []) {
  let index = 0;
  const converted = String(sqlText).replace(/\?/g, () => {
    const name = `p${index}`;
    const value = params[index];
    index += 1;
    if (value === undefined) {
      request.input(name, null);
    } else {
      request.input(name, value);
    }
    return `@${name}`;
  });

  if (index !== params.length) {
    throw new Error(
      `SQL placeholder count mismatch: expected ${params.length} params, found ${index} placeholders`,
    );
  }

  return converted;
}

function isInsertStatement(sqlText) {
  return /^\s*INSERT\b/i.test(String(sqlText || ''));
}

function extractIdentity(result) {
  const sets = result?.recordsets || [];
  for (let i = sets.length - 1; i >= 0; i--) {
    const row = sets[i]?.[0];
    if (row && row.id != null) {
      return row.id;
    }
  }
  const row = result?.recordset?.[0];
  if (row && row.id != null) {
    return row.id;
  }
  return null;
}

function rowsAffectedTotal(result) {
  const affected = result?.rowsAffected;
  if (Array.isArray(affected)) {
    return affected.reduce((sum, n) => sum + Number(n || 0), 0);
  }
  return Number(affected || 0);
}

/** SQL Server allows max 2100 params; keep headroom for prefix/suffix args */
const IN_CLAUSE_CHUNK = 2000;

class DatabaseConnection {
  constructor() {
    this.pool = null;
    this.ready = false;
  }

  _isTransientError(error) {
    const number = Number(error?.number || error?.originalError?.info?.number || 0);
    const code = String(error?.code || '').toLowerCase();
    const message = String(error?.message || '').toLowerCase();

    return (
      number === 1205 || // deadlock
      number === -2 || // timeout
      code === 'etimeout' ||
      code === 'esocket' ||
      code === 'econnreset' ||
      code === 'econnrefused' ||
      message.includes('timeout') ||
      message.includes('deadlock') ||
      message.includes('connection is closed') ||
      message.includes('failed to connect')
    );
  }

  _getRetryDelays(error) {
    if (this._isTransientError(error)) {
      return [100, 250, 500, 1000, 2000];
    }
    return null;
  }

  async _withRetry(action, context = 'database operation') {
    let lastError = null;
    let delays = null;

    for (let attempt = 0; ; attempt++) {
      try {
        return await action();
      } catch (error) {
        lastError = error;
        delays = delays || this._getRetryDelays(error);
        if (!delays || attempt >= delays.length) {
          throw error;
        }

        logger.warn(
          'DATABASE',
          `${context} failed (${error.message}); retrying in ${delays[attempt]}ms (${attempt + 1}/${delays.length})`,
        );
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }

    throw lastError;
  }

  async initialize() {
    try {
      const connectionString = process.env.MSSQL_CONNECTION_STRING;

      if (!connectionString) {
        throw new Error('MSSQL_CONNECTION_STRING environment variable is required');
      }

      this.pool = await sql.connect(connectionString);
      this.ready = true;

      const safeLabel = connectionString.replace(/Password=[^;]*/i, 'Password=***');
      logger.info('DATABASE', `Initialized SQL Server connection (${safeLabel.substring(0, 80)}…)`);
    } catch (error) {
      logger.error('DATABASE', `Initialization failed: ${error.message}`);
      throw error;
    }
  }

  async _run(sqlText, params = [], { quiet = false } = {}) {
    if (!this.ready || !this.pool) {
      throw new Error('Database not initialized');
    }

    const request = this.pool.request();
    let text = bindParams(request, sqlText, params);

    const wantsIdentity = isInsertStatement(sqlText);
    if (wantsIdentity && !/\bOUTPUT\s+INSERTED\./i.test(sqlText) && !/SCOPE_IDENTITY\s*\(/i.test(sqlText)) {
      text = `${text}; SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS id`;
    }

    const result = await request.query(text);
    const changes = rowsAffectedTotal(result);
    const lastInsertRowid = wantsIdentity ? extractIdentity(result) : null;

    return { changes, lastInsertRowid, recordset: result.recordset, result };
  }

  async exec(sqlText, params = []) {
    try {
      const { changes, lastInsertRowid } = await this._withRetry(
        () => this._run(sqlText, params),
        'Exec',
      );
      return { changes, lastInsertRowid };
    } catch (error) {
      logger.error('DATABASE', `Exec error: ${error.message} | SQL: ${sqlText}`);
      throw error;
    }
  }

  async execQuiet(sqlText, params = []) {
    try {
      const { changes, lastInsertRowid } = await this._withRetry(
        () => this._run(sqlText, params, { quiet: true }),
        'Exec quiet',
      );
      return { changes, lastInsertRowid };
    } catch (error) {
      throw error;
    }
  }

  async all(sqlText, params = []) {
    try {
      if (!this.ready || !this.pool) {
        throw new Error('Database not initialized');
      }

      const result = await this._withRetry(async () => {
        const request = this.pool.request();
        const text = bindParams(request, sqlText, params);
        return request.query(text);
      }, 'All query');

      return result.recordset || [];
    } catch (error) {
      logger.error('DATABASE', `All query error: ${error.message} | SQL: ${sqlText}`);
      throw error;
    }
  }

  async one(sqlText, params = []) {
    try {
      const rows = await this.all(sqlText, params);
      return rows.length > 0 ? rows[0] : null;
    } catch (error) {
      logger.error('DATABASE', `One query error: ${error.message} | SQL: ${sqlText}`);
      throw error;
    }
  }

  async batch(statements) {
    try {
      if (!this.ready || !this.pool) {
        throw new Error('Database not initialized');
      }

      return await this._withRetry(async () => {
        const transaction = new sql.Transaction(this.pool);
        await transaction.begin();
        const results = [];

        try {
          for (const { sql: sqlText, args } of statements) {
            const request = new sql.Request(transaction);
            let text = bindParams(request, sqlText, args || []);
            const wantsIdentity = isInsertStatement(sqlText);
            if (
              wantsIdentity &&
              !/\bOUTPUT\s+INSERTED\./i.test(sqlText) &&
              !/SCOPE_IDENTITY\s*\(/i.test(sqlText)
            ) {
              text = `${text}; SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS id`;
            }

            const result = await request.query(text);
            results.push({
              changes: rowsAffectedTotal(result),
              rowsAffected: rowsAffectedTotal(result),
              lastInsertRowid: wantsIdentity ? extractIdentity(result) : null,
            });
          }

          await transaction.commit();
          return results;
        } catch (error) {
          try {
            await transaction.rollback();
          } catch (_) {
            /* ignore rollback errors */
          }
          throw error;
        }
      }, 'Batch');
    } catch (error) {
      logger.error('DATABASE', `Batch error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Run work on one SQL Server transaction and optionally hold an application
   * lock until commit so outbox IDs cannot be observed out of order.
   */
  async transaction(work, { lockResource = null } = {}) {
    if (!this.ready || !this.pool) throw new Error('Database not initialized');
    return this._withRetry(async () => {
      const transaction = new sql.Transaction(this.pool);
      await transaction.begin();
      const tx = {
        exec: async (sqlText, params = []) => {
          const request = new sql.Request(transaction);
          let text = bindParams(request, sqlText, params);
          const wantsIdentity = isInsertStatement(sqlText);
          if (wantsIdentity && !/\bOUTPUT\s+INSERTED\./i.test(sqlText) && !/SCOPE_IDENTITY\s*\(/i.test(sqlText)) {
            text = `${text}; SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS id`;
          }
          const result = await request.query(text);
          return { changes: rowsAffectedTotal(result), lastInsertRowid: wantsIdentity ? extractIdentity(result) : null, recordset: result.recordset, result };
        },
        all: async (sqlText, params = []) => {
          const request = new sql.Request(transaction);
          const result = await request.query(bindParams(request, sqlText, params));
          return result.recordset || [];
        },
        one: async (sqlText, params = []) => {
          const rows = await tx.all(sqlText, params);
          return rows.length ? rows[0] : null;
        },
      };
      try {
        if (lockResource) {
          const lock = await tx.one(
            `DECLARE @result INT;
             EXEC @result = sp_getapplock @Resource = ?, @LockMode = 'Exclusive',
               @LockOwner = 'Transaction', @LockTimeout = 30000;
             SELECT @result AS result`,
            [String(lockResource)],
          );
          if (!lock || Number(lock.result) < 0) throw new Error(`Could not acquire database application lock: ${lockResource}`);
        }
        const result = await work(tx);
        await transaction.commit();
        return result;
      } catch (error) {
        try { await transaction.rollback(); } catch (rollbackError) {
          logger.warn('DATABASE', `Transaction rollback failed: ${rollbackError.message}`);
        }
        throw error;
      }
    }, 'Transaction');
  }

  /**
   * SELECT with a large IN (...) list, chunked under SQL Server's 2100-param limit.
   * @param {(placeholders: string) => string} buildSql e.g. (ph) => `SELECT * FROM t WHERE id IN (${ph})`
   * @param {any[]} ids
   * @param {{ prefixArgs?: any[], suffixArgs?: any[], chunkSize?: number }} [opts]
   */
  async allIn(buildSql, ids, opts = {}) {
    const list = Array.isArray(ids) ? ids : [];
    if (!list.length) return [];

    const prefixArgs = opts.prefixArgs || [];
    const suffixArgs = opts.suffixArgs || [];
    const overhead = prefixArgs.length + suffixArgs.length;
    const chunkSize = Math.max(1, (opts.chunkSize || IN_CLAUSE_CHUNK) - overhead);

    const rows = [];
    for (let i = 0; i < list.length; i += chunkSize) {
      const chunk = list.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const part = await this.all(buildSql(placeholders), [
        ...prefixArgs,
        ...chunk,
        ...suffixArgs,
      ]);
      rows.push(...part);
    }
    return rows;
  }

  /**
   * EXEC/UPDATE with a large IN (...) list, chunked under SQL Server's 2100-param limit.
   */
  async execIn(buildSql, ids, opts = {}) {
    const list = Array.isArray(ids) ? ids : [];
    if (!list.length) return { changes: 0 };

    const prefixArgs = opts.prefixArgs || [];
    const suffixArgs = opts.suffixArgs || [];
    const overhead = prefixArgs.length + suffixArgs.length;
    const chunkSize = Math.max(1, (opts.chunkSize || IN_CLAUSE_CHUNK) - overhead);

    let changes = 0;
    for (let i = 0; i < list.length; i += chunkSize) {
      const chunk = list.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const result = await this.exec(buildSql(placeholders), [
        ...prefixArgs,
        ...chunk,
        ...suffixArgs,
      ]);
      changes += Number(result?.changes || 0);
    }
    return { changes };
  }

  async save() {
    return;
  }

  async close() {
    try {
      if (this.pool) {
        await this.pool.close();
        this.pool = null;
      }
      // mssql keeps a global pool; close it so reconnect works in scripts
      try {
        await sql.close();
      } catch (_) {
        /* ignore */
      }
      this.ready = false;
      logger.info('DATABASE', 'Connection closed');
    } catch (error) {
      logger.error('DATABASE', `Close error: ${error.message}`);
    }
  }
}

let dbInstance = null;

function getDatabase() {
  if (!dbInstance) {
    dbInstance = new DatabaseConnection();
  }
  return dbInstance;
}

module.exports = { getDatabase, DatabaseConnection, sql };
