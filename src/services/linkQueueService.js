const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");
const { LinkQueueStatuses, TARGET_SLAVE_HELPS } = require("../utils/constants");
const { withKeyLock, isOperationInProgress } = require("../utils/operationLock");
const {
  canUserUseFreeTrial,
  getUserTrialAllowance,
  getCurrentFreeTrialRunId,
} = require("../utils/freeTrial");
const { isMaintenanceModeEnabled, isAdmin } = require("../bot/middleware");
const { clearExpiredTimedInfinity } = require("../utils/infiniteAccess");

class LinkQueueService {
  constructor() {}

  _activeQueueStatuses() {
    return [
      LinkQueueStatuses.PENDING,
      LinkQueueStatuses.PROCESSING,
      LinkQueueStatuses.RETRYING,
      LinkQueueStatuses.PAUSED,
    ];
  }

  async getUserQueueAllowance(userId) {
    try {
      const db = getDatabase();
      const statuses = this._activeQueueStatuses();
      const [user, pkg, queued, trial] = await Promise.all([
        db.one(
          "SELECT infinite_links, is_vip, infinite_links_until FROM users WHERE id = ?",
          [userId],
        ),
        db.one(
          "SELECT remaining_links FROM user_packages WHERE user_id = ?",
          [userId],
        ),
        db.one(
          `SELECT COUNT(*) as cnt
           FROM link_queue
           WHERE user_id = ?
             AND skip_decrement = 0
             AND decrement_applied = 0
             AND status IN (?, ?, ?, ?)`,
          [userId, ...statuses],
        ),
        getUserTrialAllowance(userId),
      ]);

      const access = await clearExpiredTimedInfinity(db, userId, user);

      const queuedLinks = Number(queued?.cnt || 0);
      const infinite = access.infinite;
      const remainingLinks = Number(pkg?.remaining_links || 0);
      const availablePaid = infinite
        ? Number.MAX_SAFE_INTEGER
        : Math.max(remainingLinks - queuedLinks, 0);
      const availableTrial = Number(trial?.available || 0);

      return {
        remainingLinks,
        queuedLinks,
        availableLinks: availablePaid,
        availableTrialLinks: availableTrial,
        trialActive: Boolean(trial?.active),
        trialLimit: Number(trial?.limit || 0),
        trialUsed: Number(trial?.used || 0),
        infinite,
        isVip: access.vip,
        timedActive: Boolean(access.timedActive),
        infiniteUntil: access.until,
      };
    } catch (error) {
      logger.error("QUEUE", "getUserQueueAllowance error: " + error.message);
      return {
        remainingLinks: 0,
        queuedLinks: 0,
        availableLinks: 0,
        availableTrialLinks: 0,
        trialActive: false,
        trialLimit: 0,
        trialUsed: 0,
        infinite: false,
        isVip: false,
        timedActive: false,
        infiniteUntil: null,
      };
    }
  }

  async isLinkAlreadyCompleted(linkUrl) {
    try {
      const db = getDatabase();
      const row = await db.one(
        "SELECT TOP 1 1 as ok FROM link_queue WHERE link_url = ? AND status = ?",
        [linkUrl, LinkQueueStatuses.COMPLETED],
      );
      return Boolean(row);
    } catch (error) {
      logger.error("QUEUE", "isLinkAlreadyCompleted error: " + error.message);
      return false;
    }
  }

  async isLinkAlreadyInQueue(linkUrl) {
    try {
      const db = getDatabase();
      const statuses = this._activeQueueStatuses();
      const placeholders = statuses.map(() => "?").join(", ");
      const row = await db.one(
        `SELECT TOP 1 1 as ok FROM link_queue WHERE link_url = ? AND status IN (${placeholders})`,
        [linkUrl, ...statuses],
      );
      return Boolean(row);
    } catch (error) {
      logger.error("QUEUE", "isLinkAlreadyInQueue error: " + error.message);
      return false;
    }
  }

  async countUserActiveLinkCopies(userId, linkUrl) {
    try {
      const db = getDatabase();
      const statuses = this._activeQueueStatuses();
      const placeholders = statuses.map(() => "?").join(", ");
      const row = await db.one(
        `SELECT COUNT(*) as cnt
         FROM link_queue
         WHERE user_id = ? AND link_url = ? AND status IN (${placeholders})`,
        [userId, linkUrl, ...statuses],
      );
      return Number(row?.cnt || 0);
    } catch (error) {
      logger.error("QUEUE", "countUserActiveLinkCopies error: " + error.message);
      return 0;
    }
  }

  async addLinkToQueue(userId, linkUrl, options = {}) {
    const lockKey = `link_queue:add:${userId}`;
    return withKeyLock(lockKey, async () => {
      if (await isMaintenanceModeEnabled()) {
        const allowAdmin =
          options.allowDuringMaintenance === true ||
          (await (async () => {
            try {
              const db = getDatabase();
              const row = await db.one(
                "SELECT telegram_id FROM users WHERE id = ?",
                [userId],
              );
              return isAdmin(row?.telegram_id);
            } catch {
              return false;
            }
          })());

        if (!allowAdmin) {
          return {
            success: false,
            added: false,
            reason: "MAINTENANCE",
            error: "Bot is under maintenance",
          };
        }
      }

      const db = getDatabase();

      if (await this.isLinkAlreadyCompleted(linkUrl)) {
        return {
          success: false,
          added: false,
          reason: "LINK_ALREADY_COMPLETED",
          error: "Link was already completed previously",
        };
      }

      const activeCopies = await this.countUserActiveLinkCopies(userId, linkUrl);
      if (activeCopies >= 1) {
        return {
          success: false,
          added: false,
          reason: "LINK_ALREADY_IN_QUEUE",
          error: "This link is already in the queue",
        };
      }

      // Re-check after lock: never trust a stale skipDecrement hint from the caller.
      // Free trial only if still active with remaining allowance.
      const allowance = await this.getUserQueueAllowance(userId);
      const trialStillAllowed = await canUserUseFreeTrial(userId);
      const skipDecrement =
        options.skipDecrement !== false &&
        trialStillAllowed &&
        Number(allowance.availableTrialLinks || 0) > 0;
      const freeTrialRunId = skipDecrement
        ? await getCurrentFreeTrialRunId()
        : null;

      // Fresh infinity check after expiry clear inside getUserQueueAllowance
      const infiniteNow = Boolean(allowance.infinite);

      const targetVisits = options.targetVisits || TARGET_SLAVE_HELPS;
      const remainingVisits = options.remainingVisits || targetVisits;
      const verifiedAccountIds = options.verifiedAccountIds || [];
      const reviewOfQueueId = options.reviewOfQueueId || null;

      if (skipDecrement) {
        if (Number(allowance.availableTrialLinks || 0) <= 0) {
          return {
            success: false,
            added: false,
            reason: "QUEUE_LIMIT_REACHED",
            error: "No free trial links remaining for this user",
            ...allowance,
          };
        }
      } else if (!infiniteNow && allowance.availableLinks <= 0) {
        return {
          success: false,
          added: false,
          reason: "QUEUE_LIMIT_REACHED",
          error: "No available links after queued links",
          ...allowance,
        };
      }

      const batchStmts = [
        {
          sql: "INSERT INTO link_queue (user_id, link_url, status, skip_decrement, free_trial_link, free_trial_run_id, target_visits, required_visits, remaining_visits, verified_account_ids, review_of_queue_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [
            userId,
            linkUrl,
            LinkQueueStatuses.PENDING,
            skipDecrement ? 1 : 0,
            skipDecrement ? 1 : 0,
            freeTrialRunId,
            targetVisits,
            targetVisits,
            remainingVisits,
            JSON.stringify(verifiedAccountIds),
            reviewOfQueueId,
            new Date().toISOString(),
          ],
        },
      ];

      // VIP unpaid only for billable VIP usage — not free-trial or timed-infinity links.
      const countAsVipUnpaid =
        allowance.isVip && !skipDecrement && !allowance.timedActive;
      if (countAsVipUnpaid) {
        batchStmts.push({
          sql: "UPDATE users SET vip_unpaid_links = vip_unpaid_links + 1 WHERE id = ? AND is_vip = 1",
          args: [userId],
        });
      }

      let batchResults;
      try {
        batchResults = await db.batch(batchStmts);
      } catch (insertErr) {
        const msg = String(insertErr.message || "").toLowerCase();
        // Fallback if free_trial_run_id / free_trial_link columns are not migrated yet
        if (msg.includes("free_trial_run_id") || msg.includes("free_trial_link")) {
          batchResults = await db.batch([
            {
              sql: "INSERT INTO link_queue (user_id, link_url, status, skip_decrement, target_visits, required_visits, remaining_visits, verified_account_ids, review_of_queue_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              args: [
                userId,
                linkUrl,
                LinkQueueStatuses.PENDING,
                skipDecrement ? 1 : 0,
                targetVisits,
                targetVisits,
                remainingVisits,
                JSON.stringify(verifiedAccountIds),
                reviewOfQueueId,
                new Date().toISOString(),
              ],
            },
            ...(countAsVipUnpaid
              ? [
                  {
                    sql: "UPDATE users SET vip_unpaid_links = vip_unpaid_links + 1 WHERE id = ? AND is_vip = 1",
                    args: [userId],
                  },
                ]
              : []),
          ]);
        } else {
          throw insertErr;
        }
      }
      const linkId = batchResults[0]?.lastInsertRowid;

      const pendingCount = await db.one(
        "SELECT COUNT(*) as cnt FROM link_queue WHERE status IN ('pending', 'retrying')",
      );

      // Debit happens only when the link COMPLETED (browserPoolService), not at enqueue.
      logger.info(
        "QUEUE",
        "Link added to queue: " + linkUrl.substring(0, 40) + "... (ID: " + linkId + ", Position: " + pendingCount.cnt + ", Trial: " + skipDecrement + ", DebitOnComplete: true)",
      );

      return {
        success: true,
        added: true,
        linkId,
        queuePosition: pendingCount.cnt,
        skipDecrement,
        remainingVisits,
      };
    }).catch((error) => {
      if (isOperationInProgress(error)) {
        logger.warn("QUEUE", `Concurrent link queue add blocked for user ${userId}`);
        return {
          success: false,
          added: false,
          reason: "QUEUE_ADD_IN_PROGRESS",
          error: "Another link is being queued for this user",
        };
      }
      logger.error("QUEUE", "Add link error: " + error.message);
      return { success: false, added: false, error: error.message };
    });
  }

  async getRemainingLinks(userId) {
    try {
      const db = getDatabase();
      const result = await db.one(
        "SELECT remaining_links FROM user_packages WHERE user_id = ?",
        [userId],
      );
      return result?.remaining_links || 0;
    } catch (error) {
      logger.error("QUEUE", "Get remaining links error: " + error.message);
      return 0;
    }
  }

  async hasActiveLink(userId) {
    try {
      const db = getDatabase();
      const result = await db.one(
        "SELECT COUNT(*) as cnt FROM link_queue WHERE user_id = ? AND status IN ('pending', 'processing', 'retrying', 'paused')",
        [userId],
      );
      return (result?.cnt || 0) > 0;
    } catch (error) {
      logger.error("QUEUE", "hasActiveLink error: " + error.message);
      return false;
    }
  }

  async getQueuePosition(linkId) {
    try {
      const db = getDatabase();
      const activeLinks = await db.all(
        `SELECT id
         FROM link_queue
         WHERE status IN ('processing', 'retrying', 'pending')
         ORDER BY
           CASE status
             WHEN 'processing' THEN 0
             WHEN 'retrying' THEN 1
             ELSE 2
           END,
           created_at ASC`,
      );
      const idx = activeLinks.findIndex((l) => l.id === linkId);
      return idx >= 0 ? idx + 1 : 0;
    } catch (error) {
      logger.error("QUEUE", "getQueuePosition error: " + error.message);
      return 0;
    }
  }

  async getTotalPendingCount() {
    try {
      const db = getDatabase();
      const result = await db.one(
        "SELECT COUNT(*) as cnt FROM link_queue WHERE status IN ('pending', 'processing')",
      );
      return result?.cnt || 0;
    } catch (error) {
      logger.error("QUEUE", "getTotalPendingCount error: " + error.message);
      return 0;
    }
  }

  async recoverStuckLinks() {
    try {
      const db = getDatabase();
      const stuckLinks = await db.all(
        "SELECT id, user_id, link_url, skip_decrement, chat_id, message_id FROM link_queue WHERE status IN ('processing', 'retrying')",
      );

      if (stuckLinks.length === 0) {
        logger.info("QUEUE", "No stuck links to recover");
        return [];
      }

      logger.warn("QUEUE", "Recovering " + stuckLinks.length + " stuck processing/retrying links from previous session -- keeping as RETRYING for re-processing");

      for (const link of stuckLinks) {
        await db.exec("UPDATE link_queue SET status = ? WHERE id = ?", [LinkQueueStatuses.RETRYING, link.id]);
        await db.exec("UPDATE link_usage_detailed SET status = ? WHERE queue_id = ?", [LinkQueueStatuses.RETRYING, link.id]);
      }

      logger.info("QUEUE", "Recovered " + stuckLinks.length + " stuck links -- marked as retrying, will be re-processed when pool recovers");
      return stuckLinks;
    } catch (error) {
      logger.error("QUEUE", "recoverStuckLinks error: " + error.message);
      return [];
    }
  }

  async cancelLink(userId, linkId) {
    const db = getDatabase();

    const result = await db.exec(
      `UPDATE link_queue
       SET status = 'cancelled', completed_at = SYSUTCDATETIME()
       WHERE id = ? AND user_id = ? AND status IN ('pending', 'retrying', 'paused')`,
      [linkId, userId]
    );

    const rowsAffected = result?.changes ?? result?.rowsAffected ?? 0;

    if (rowsAffected === 0) {
      const link = await db.one(
        "SELECT status FROM link_queue WHERE id = ? AND user_id = ?",
        [linkId, userId]
      );

      if (!link) {
        return { success: false, reason: 'NOT_FOUND' };
      }

      if (link.status === 'cancelled') {
        return { success: false, reason: 'ALREADY_CANCELLED' };
      }

      if (link.status === 'completed' || link.status === 'partial') {
        return { success: false, reason: 'ALREADY_COMPLETED' };
      }

      if (link.status === 'processing') {
        return { success: false, reason: 'CURRENTLY_PROCESSING' };
      }

      return { success: false, reason: 'NOT_CANCELLABLE', status: link.status };
    }

    const linkInfo = await db.one(
      "SELECT skip_decrement, decrement_applied, user_id FROM link_queue WHERE id = ?",
      [linkId]
    );

    // Debit-on-complete: refund only if a debit was already applied (rare for user cancel).
    if (linkInfo && !linkInfo.skip_decrement && linkInfo.decrement_applied) {
      await db.exec(
        "UPDATE user_packages SET remaining_links = remaining_links + 1 WHERE user_id = ?",
        [userId]
      );
    }

    await db.exec(
      "UPDATE link_usage_detailed SET status = 'cancelled' WHERE queue_id = ?",
      [linkId]
    );

    const browserPoolService = require('./browserPoolService');
    browserPoolService.removeFromQueue(linkId);

    return { success: true };
  }

  async getQueueStatus(userId = null) {
    try {
      const db = getDatabase();

      if (userId) {
        const userLinks = await db.all(
          "SELECT id, link_url, status, created_at FROM link_queue WHERE user_id = ? ORDER BY created_at ASC",
          [userId],
        );
        return {
          totalInQueue:
            (
              await db.one(
                "SELECT COUNT(*) as cnt FROM link_queue WHERE status IN ('pending', 'retrying')",
              )
            )?.cnt || 0,
          userLinksInQueue: userLinks.filter((l) => l.status === "pending" || l.status === "retrying")
            .length,
          userLinks: userLinks.map((l) => ({
            id: l.id,
            url: l.link_url,
            status: l.status,
          })),
        };
      }

      const rows = await db.all(
        "SELECT status, COUNT(*) AS cnt FROM link_queue GROUP BY status",
      );
      const byStatus = {};
      for (const row of rows || []) {
        byStatus[String(row.status || "")] = Number(row.cnt || 0);
      }

      const pending = byStatus.pending || 0;
      const retrying = byStatus.retrying || 0;
      const processingOnly = byStatus.processing || 0;
      const completedOnly = byStatus.completed || 0;
      const partial = byStatus.partial || 0;
      // Historical partial rows still count as billed finishes; new runs only complete
      const completed = completedOnly + partial;
      const expired = byStatus.expired || 0;
      const failed = byStatus.failed || 0;

      return {
        totalLinksInQueue:
          pending +
          retrying +
          processingOnly +
          completedOnly +
          partial +
          expired +
          failed +
          (byStatus.paused || 0) +
          (byStatus.cancelled || 0),
        pending: pending + retrying,
        completed,
        processing: processingOnly + retrying,
        expired,
        failed,
      };
    } catch (error) {
      logger.error("QUEUE", "Get queue status error: " + error.message);
      return {
        totalLinksInQueue: 0,
        pending: 0,
        completed: 0,
        processing: 0,
        expired: 0,
        failed: 0,
      };
    }
  }

  async getAdminQueueItems(page = 1, pageSize = 10) {
    try {
      const db = getDatabase();
      const safePage = Math.max(parseInt(page, 10) || 1, 1);
      const safePageSize = Math.max(parseInt(pageSize, 10) || 10, 1);
      const offset = (safePage - 1) * safePageSize;
      const statuses = [
        LinkQueueStatuses.PENDING,
        LinkQueueStatuses.RETRYING,
        LinkQueueStatuses.PROCESSING,
      ];

      const totalRow = await db.one(
        `SELECT COUNT(*) as cnt
         FROM link_queue
         WHERE status IN (?, ?, ?)`,
        statuses,
      );
      const items = await db.all(
        `SELECT l.id, l.user_id, l.link_url, l.status, l.created_at,
                u.telegram_id, u.username
         FROM link_queue l
         JOIN users u ON u.id = l.user_id
         WHERE l.status IN (?, ?, ?)
         ORDER BY
           CASE l.status
             WHEN 'processing' THEN 0
             WHEN 'retrying' THEN 1
             ELSE 2
           END,
           l.created_at ASC
         OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
        [...statuses, offset, safePageSize],
      );

      return {
        items,
        total: totalRow?.cnt || 0,
        page: safePage,
        pageSize: safePageSize,
        totalPages: Math.max(Math.ceil((totalRow?.cnt || 0) / safePageSize), 1),
      };
    } catch (error) {
      logger.error("QUEUE", "getAdminQueueItems error: " + error.message);
      return { items: [], total: 0, page, pageSize, totalPages: 1 };
    }
  }
}

module.exports = new LinkQueueService();
