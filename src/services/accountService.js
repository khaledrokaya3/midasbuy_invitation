const { getDatabase } = require('../database/db');
const { ACCOUNT_USAGE_LIMIT } = require('../utils/constants');
const logger = require('../utils/logger');

const BULK_INSERT_CHUNK_SIZE = 80;

class AccountService {
  async addAccount(email, password) {
    try {
      const db = getDatabase();
      const result = await db.exec(
        `MERGE accounts AS target
         USING (SELECT ? AS email, ? AS password) AS source
         ON target.email = source.email
         WHEN NOT MATCHED THEN INSERT (email, password) VALUES (source.email, source.password);`,
        [email, password]
      );
      const changes = result?.changes ?? result?.rowsAffected ?? 0;
      if (changes === 0) {
        return { success: false, duplicate: true };
      }
      return { success: true, duplicate: false };
    } catch (error) {
      logger.error('AccountService', `addAccount error: ${error.message}`);
      throw error;
    }
  }

  async addBulkAccounts(lines) {
    const candidates = [];
    const seen = new Set();
    let invalidOrDupInFile = 0;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const [email, password] = trimmed.split(':');
      if (!email || !password) {
        invalidOrDupInFile++;
        continue;
      }

      const emailKey = email.trim().toLowerCase();
      if (seen.has(emailKey)) {
        invalidOrDupInFile++;
        continue;
      }
      seen.add(emailKey);
      candidates.push({ email: email.trim(), password: password.trim() });
    }

    if (candidates.length === 0) {
      return { added: 0, skipped: invalidOrDupInFile };
    }

    const db = getDatabase();
    let added = 0;

    try {
      for (let i = 0; i < candidates.length; i += BULK_INSERT_CHUNK_SIZE) {
        const chunk = candidates.slice(i, i + BULK_INSERT_CHUNK_SIZE);
        const stmts = chunk.map(({ email, password }) => ({
          sql: `MERGE accounts AS target
                USING (SELECT ? AS email, ? AS password) AS source
                ON target.email = source.email
                WHEN NOT MATCHED THEN INSERT (email, password) VALUES (source.email, source.password);`,
          args: [email, password],
        }));

        const results = await db.batch(stmts);
        for (const result of results || []) {
          const changes = result?.rowsAffected ?? result?.changes ?? 0;
          if (Number(changes) > 0) added++;
        }
      }
    } catch (error) {
      logger.error('AccountService', `addBulkAccounts error: ${error.message}`);
      throw error;
    }

    const skipped = invalidOrDupInFile + (candidates.length - added);
    return { added, skipped };
  }

  async updateAccount(email, newPassword) {
    try {
      const db = getDatabase();
      const result = await db.exec(
        `UPDATE accounts
         SET password = ?,
             login_fail_count = 0,
             status = CASE WHEN status = 'need_review' THEN 'active' ELSE status END,
             session_token = NULL,
             session_token_expires_at = NULL,
             session_state = 'init'
         WHERE email = ?`,
        [newPassword, email],
      );
      const changes = Number(result?.changes ?? result?.rowsAffected ?? 0);
      return changes > 0;
    } catch (error) {
      logger.error('AccountService', `updateAccount error: ${error.message}`);
      throw error;
    }
  }

  async deleteAccount(email) {
    try {
      const db = getDatabase();
      const existing = await db.one(
        "SELECT id FROM accounts WHERE email = ?",
        [email],
      );
      if (!existing) {
        return { deleted: false, accountId: null };
      }
      const accountId = existing.id;
      const result = await db.exec("DELETE FROM accounts WHERE email = ?", [
        email,
      ]);
      const changes = result?.changes ?? result?.rowsAffected ?? 0;
      return {
        deleted: Number(changes) > 0,
        accountId,
      };
    } catch (error) {
      logger.error("AccountService", `deleteAccount error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Narrow account list for admin export / UI.
   * Uses accounts.usage_count (no account_usage JOIN). Pages internally.
   */
  async getAllAccounts({ pageSize = 500 } = {}) {
    try {
      const db = getDatabase();
      const size = Math.max(50, Math.min(Number(pageSize) || 500, 1000));
      const accounts = [];
      let offset = 0;

      while (true) {
        const page = await db.all(
          `SELECT id, email, password, status, usage_count, login_fail_count, created_at
           FROM accounts
           ORDER BY created_at DESC, id DESC
           OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
          [offset, size],
        );
        if (!page?.length) break;
        accounts.push(...page);
        if (page.length < size) break;
        offset += page.length;
      }

      return accounts;
    } catch (error) {
      logger.error('AccountService', `getAllAccounts error: ${error.message}`);
      throw error;
    }
  }

  async recordAccountUsage(accountId) {
    try {
      const db = getDatabase();
      await db.exec(
        'INSERT INTO account_usage (account_id, used_at) VALUES (?, SYSUTCDATETIME())',
        [accountId]
      );
    } catch (error) {
      logger.error('AccountService', `recordAccountUsage error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Under-limit active accounts from accounts.usage_count (no JOIN).
   */
  async getAvailableAccounts(count = 2) {
    try {
      const db = getDatabase();
      const accounts = await db.all(
        `SELECT id, email, password, status, usage_count, login_fail_count, created_at
         FROM accounts
         WHERE status = 'active' AND usage_count < ?
         ORDER BY usage_count DESC, id ASC
         OFFSET 0 ROWS FETCH NEXT ? ROWS ONLY`,
        [ACCOUNT_USAGE_LIMIT, count],
      );
      return accounts || [];
    } catch (error) {
      logger.error('AccountService', `getAvailableAccounts error: ${error.message}`);
      throw error;
    }
  }

  async getTotalAccountCount() {
    try {
      const db = getDatabase();
      const result = await db.one('SELECT COUNT(*) as count FROM accounts');
      return result.count;
    } catch (error) {
      logger.error('AccountService', `getTotalAccountCount error: ${error.message}`);
      throw error;
    }
  }
}

module.exports = new AccountService();
