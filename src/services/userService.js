const { getDatabase } = require("../database/db");
const { PENDING, APPROVED, BLOCKED } = require("../utils/constants");
const logger = require("../utils/logger");

class UserService {
  async getUserById(telegramId) {
    try {
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE telegram_id = ?", [
        telegramId.toString(),
      ]);
      return user;
    } catch (error) {
      logger.error("UserService", `getUserById error: ${error.message}`);
      throw error;
    }
  }

  async createUser(telegramId, username, fullName, language = "en") {
    try {
      const db = getDatabase();
      const { generateReferralCode } = require("./referralService");
      for (let attempt = 0; attempt < 30; attempt++) {
        const code = generateReferralCode();
        try {
          await db.exec(
            "INSERT INTO users (telegram_id, username, full_name, approved, language, referral_code) VALUES (?, ?, ?, ?, ?, ?)",
            [
              telegramId.toString(),
              username,
              fullName,
              PENDING,
              language,
              code,
            ],
          );
          return await this.getUserById(telegramId);
        } catch (error) {
          const msg = String(error.message || "").toLowerCase();
          if (msg.includes("unique") && msg.includes("referral")) {
            continue;
          }
          const existing = await this.getUserById(telegramId);
          if (existing) return existing;
          throw error;
        }
      }
      throw new Error("Failed to create user with referral code");
    } catch (error) {
      logger.error("UserService", `createUser error: ${error.message}`);
      throw error;
    }
  }

  async approveUser(telegramId) {
    try {
      const db = getDatabase();
      await db.exec("UPDATE users SET approved = ? WHERE telegram_id = ?", [
        APPROVED,
        telegramId.toString(),
      ]);
      return await this.getUserById(telegramId);
    } catch (error) {
      logger.error("UserService", `approveUser error: ${error.message}`);
      throw error;
    }
  }

  async blockUser(telegramId) {
    try {
      const db = getDatabase();
      await db.exec("UPDATE users SET approved = ? WHERE telegram_id = ?", [
        BLOCKED,
        telegramId.toString(),
      ]);
      return await this.getUserById(telegramId);
    } catch (error) {
      logger.error("UserService", `blockUser error: ${error.message}`);
      throw error;
    }
  }

  async unblockUser(telegramId) {
    try {
      const db = getDatabase();
      await db.exec("UPDATE users SET approved = ? WHERE telegram_id = ?", [
        APPROVED,
        telegramId.toString(),
      ]);
      return await this.getUserById(telegramId);
    } catch (error) {
      logger.error("UserService", `unblockUser error: ${error.message}`);
      throw error;
    }
  }

  async adjustBalance(telegramId, amount) {
    try {
      const db = getDatabase();
      await db.exec(
        "UPDATE users SET balance = balance + ?, balance_usd = balance_usd + ? WHERE telegram_id = ?",
        [amount, amount, telegramId.toString()],
      );
      return await this.getUserById(telegramId);
    } catch (error) {
      logger.error("UserService", `adjustBalance error: ${error.message}`);
      throw error;
    }
  }

  async getBalanceUsd(telegramId) {
    try {
      const db = getDatabase();
      const user = await db.one(
        "SELECT balance_usd FROM users WHERE telegram_id = ?",
        [telegramId.toString()],
      );
      return user ? user.balance_usd || 0 : 0;
    } catch (error) {
      logger.error("UserService", `getBalanceUsd error: ${error.message}`);
      throw error;
    }
  }

  async getBalanceEgp(telegramId) {
    try {
      const db = getDatabase();
      const user = await db.one(
        "SELECT balance_egp FROM users WHERE telegram_id = ?",
        [telegramId.toString()],
      );
      return user ? user.balance_egp || 0 : 0;
    } catch (error) {
      logger.error("UserService", `getBalanceEgp error: ${error.message}`);
      throw error;
    }
  }

  async adjustBalanceUsd(telegramId, amount, adminId = null, adminNote = null) {
    try {
      const db = getDatabase();
      const userBefore = await this.getUserById(telegramId);
      const beforeUsd = userBefore ? userBefore.balance_usd || 0 : 0;
      const beforeEgp = userBefore ? userBefore.balance_egp || 0 : 0;
      await db.exec(
        "UPDATE users SET balance_usd = balance_usd + ? WHERE telegram_id = ?",
        [amount, telegramId.toString()],
      );
      const user = await this.getUserById(telegramId);
      const afterUsd = user ? user.balance_usd || 0 : 0;
      const afterEgp = user ? user.balance_egp || 0 : 0;

      await db.exec(
        "INSERT INTO balance_history (user_id, action_type, action_id, amount_usd, amount_egp, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, admin_id, admin_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          user.id,
          adminId ? "admin_adjust" : "deposit",
          null,
          amount,
          0,
          beforeUsd,
          afterUsd,
          beforeEgp,
          afterEgp,
          adminId,
          adminNote,
          new Date().toISOString(),
        ],
      );
      return user;
    } catch (error) {
      logger.error("UserService", `adjustBalanceUsd error: ${error.message}`);
      throw error;
    }
  }

  async adjustBalanceEgp(telegramId, amount, adminId = null, adminNote = null) {
    try {
      const db = getDatabase();
      const userBefore = await this.getUserById(telegramId);
      const before = userBefore ? userBefore.balance_egp || 0 : 0;
      await db.exec(
        "UPDATE users SET balance_egp = balance_egp + ? WHERE telegram_id = ?",
        [amount, telegramId.toString()],
      );
      const user = await this.getUserById(telegramId);
      const after = user ? user.balance_egp || 0 : 0;

      const beforeUsd = userBefore ? userBefore.balance_usd || 0 : 0;
      const afterUsd = user ? user.balance_usd || 0 : 0;

      await db.exec(
        "INSERT INTO balance_history (user_id, action_type, action_id, amount_usd, amount_egp, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, admin_id, admin_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          user.id,
          adminId ? "admin_adjust" : "deposit",
          null,
          0,
          amount,
          beforeUsd,
          afterUsd,
          before,
          after,
          adminId,
          adminNote,
          new Date().toISOString(),
        ],
      );
      return user;
    } catch (error) {
      logger.error("UserService", `adjustBalanceEgp error: ${error.message}`);
      throw error;
    }
  }

  async logBalanceHistory(
    userId,
    actionType,
    actionId,
    amountUsd,
    amountEgp,
    balanceUsdBefore,
    balanceUsdAfter,
    balanceEgpBefore,
    balanceEgpAfter,
    adminId,
    adminNote,
  ) {
    try {
      const db = getDatabase();
      await db.exec(
        "INSERT INTO balance_history (user_id, action_type, action_id, amount_usd, amount_egp, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, admin_id, admin_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          userId,
          adminId ? "admin_adjust" : "deposit",
          null,
          amountUsd,
          amountEgp,
          balanceUsdBefore,
          balanceUsdAfter,
          balanceEgpBefore,
          balanceEgpAfter,
          adminId,
          adminNote,
          new Date().toISOString(),
        ],
      );
    } catch (error) {
      logger.error("UserService", `logBalanceHistory error: ${error.message}`);
    }
  }

  async setLanguage(telegramId, lang) {
    try {
      const db = getDatabase();
      await db.exec("UPDATE users SET language = ? WHERE telegram_id = ?", [
        lang,
        telegramId.toString(),
      ]);
      return await this.getUserById(telegramId);
    } catch (error) {
      logger.error("UserService", `setLanguage error: ${error.message}`);
      throw error;
    }
  }

  async getAllUsers(approvedFilter = null) {
    try {
      const db = getDatabase();
      const query = `
        SELECT
          u.*,
          COALESCE((
            SELECT TOP 1 up.remaining_links
            FROM user_packages up
            WHERE up.user_id = u.id
          ), 0) AS remaining_links
        FROM users u
        ${approvedFilter !== null ? "WHERE u.approved = ?" : ""}
        ORDER BY u.created_at DESC
      `;
      const params = approvedFilter !== null ? [approvedFilter] : [];
      return await db.all(query, params);
    } catch (error) {
      logger.error("UserService", `getAllUsers error: ${error.message}`);
      throw error;
    }
  }

  async getUserDeposits(telegramId) {
    try {
      const db = getDatabase();
      const user = await this.getUserById(telegramId);
      if (!user) return [];

      const deposits = await db.all(
        "SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC",
        [user.id],
      );
      return deposits;
    } catch (error) {
      logger.error("UserService", `getUserDeposits error: ${error.message}`);
      throw error;
    }
  }

  async getAllApplications() {
    try {
      const db = getDatabase();
      const applications = await db.all(
        "SELECT * FROM applications WHERE status = 'pending' ORDER BY created_at ASC",
      );
      return applications;
    } catch (error) {
      logger.error("UserService", `getAllApplications error: ${error.message}`);
      throw error;
    }
  }

  async createApplication(telegramId) {
    try {
      const db = getDatabase();
      await db.exec(
        "INSERT INTO applications (telegram_id, status) VALUES (?, ?)",
        [telegramId.toString(), "pending"],
      );
    } catch (error) {
      logger.error("UserService", `createApplication error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Aggregate stats for admin Users Management header.
   */
  async getUsersAnalytics() {
    try {
      const db = getDatabase();
      const statusRow = await db.one(
        `SELECT
           SUM(CASE WHEN approved = ? THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN approved = ? THEN 1 ELSE 0 END) AS blocked_count,
           SUM(CASE WHEN ISNULL(infinite_links, 0) = 1 THEN 1 ELSE 0 END) AS infinity_count,
           SUM(ISNULL(balance_usd, 0)) AS total_usd,
           SUM(ISNULL(balance_egp, 0)) AS total_egp
         FROM users`,
        [APPROVED, BLOCKED],
      );

      const linksRow = await db.one(
        `SELECT SUM(ISNULL(up.remaining_links, 0)) AS total_remaining_links
         FROM user_packages up
         INNER JOIN users u ON u.id = up.user_id
         WHERE ISNULL(u.infinite_links, 0) = 0`,
      );

      return {
        activeCount: Number(statusRow?.active_count || 0),
        blockedCount: Number(statusRow?.blocked_count || 0),
        infinityCount: Number(statusRow?.infinity_count || 0),
        totalUsd: Number(statusRow?.total_usd || 0),
        totalEgp: Number(statusRow?.total_egp || 0),
        totalRemainingLinks: Number(linksRow?.total_remaining_links || 0),
      };
    } catch (error) {
      logger.error("UserService", `getUsersAnalytics error: ${error.message}`);
      throw error;
    }
  }

  formatUsersManagementMessage(analytics) {
    const a = analytics || {};
    return (
      `👥 <b>Users Management</b>\n\n` +
      `✅ Active: <b>${a.activeCount ?? 0}</b>\n` +
      `🛑 Blocked: <b>${a.blockedCount ?? 0}</b>\n` +
      `🇺🇸 Total USD: <b>${Number(a.totalUsd || 0).toFixed(2)}</b>\n` +
      `🇪🇬 Total EGP: <b>${Number(a.totalEgp || 0).toFixed(2)}</b>\n` +
      `🔗 Total remaining links: <b>${a.totalRemainingLinks ?? 0}</b>\n` +
      `♾️ Infinity users: <b>${a.infinityCount ?? 0}</b>`
    );
  }
}

module.exports = new UserService();
