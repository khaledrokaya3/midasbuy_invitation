const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");
const { LinkFetchQueueStatuses } = require("../utils/constants");
const { withKeyLock, isOperationInProgress } = require("../utils/operationLock");
const {
  canUserUseFreeTrial,
} = require("../utils/freeTrial");
const linkQueueService = require("./linkQueueService");

class LinkFetchQueueService {
  constructor() {
    /** @type {Map<number, { abort: boolean, adminId?: string|null }>} */
    this._cancelFlags = new Map();
  }

  requestAbort(fetchId, adminId = null) {
    this._cancelFlags.set(Number(fetchId), {
      abort: true,
      adminId: adminId != null ? String(adminId) : null,
    });
  }

  clearAbort(fetchId) {
    this._cancelFlags.delete(Number(fetchId));
  }

  shouldAbort(fetchId) {
    return Boolean(this._cancelFlags.get(Number(fetchId))?.abort);
  }

  async getById(id) {
    const db = getDatabase();
    return db.one("SELECT * FROM link_fetch_queue WHERE id = ?", [id]);
  }

  async countActiveFetchSlots(userId) {
    const db = getDatabase();
    const row = await db.one(
      `SELECT COUNT(*) as cnt
       FROM link_fetch_queue
       WHERE user_id = ?
         AND skip_decrement = 0
         AND status IN (?, ?, ?)`,
      [
        userId,
        LinkFetchQueueStatuses.PENDING,
        LinkFetchQueueStatuses.PROCESSING,
        LinkFetchQueueStatuses.READY,
      ],
    );
    return Number(row?.cnt || 0);
  }

  async addPlayerIdToQueue(userId, playerId, meta = {}) {
    return withKeyLock(`fetch:add:${userId}`, async () => {
      const db = getDatabase();
      const allowance = await linkQueueService.getUserQueueAllowance(userId);
      const fetchSlots = await this.countActiveFetchSlots(userId);
      const wantTrial =
        meta.skipDecrement === true ||
        (meta.skipDecrement !== false && (await canUserUseFreeTrial(userId)));
      const skipDecrement =
        wantTrial && Number(allowance.availableTrialLinks || 0) > 0;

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
      } else if (!allowance.infinite) {
        const availableAfterFetch = Math.max(
          Number(allowance.availableLinks || 0) - fetchSlots,
          0,
        );
        if (availableAfterFetch <= 0) {
          return {
            success: false,
            added: false,
            reason: "QUEUE_LIMIT_REACHED",
            error: "No available links after queued fetch slots",
            remainingLinks: allowance.remainingLinks,
            queuedLinks: Number(allowance.queuedLinks || 0) + fetchSlots,
            availableLinks: availableAfterFetch,
          };
        }
      }

      const result = await db.exec(
        `INSERT INTO link_fetch_queue
          (user_id, player_id, status, skip_decrement, chat_id, created_at)
         VALUES (?, ?, ?, ?, ?, SYSUTCDATETIME())`,
        [
          userId,
          String(playerId),
          LinkFetchQueueStatuses.PENDING,
          skipDecrement ? 1 : 0,
          meta.chatId != null ? Number(meta.chatId) : null,
        ],
      );
      const fetchId = result?.lastInsertRowid;
      const position = await this.getQueuePosition(fetchId);

      logger.info(
        "FETCH_QUEUE",
        `Player ID queued: ${playerId} (fetchId=${fetchId}, pos=${position}, trial=${skipDecrement})`,
      );

      return {
        success: true,
        added: true,
        fetchId,
        queuePosition: position,
        skipDecrement,
      };
    }).catch((error) => {
      if (isOperationInProgress(error)) {
        return {
          success: false,
          added: false,
          reason: "QUEUE_ADD_IN_PROGRESS",
          error: "Another player id is being queued for this user",
        };
      }
      logger.error("FETCH_QUEUE", `addPlayerIdToQueue error: ${error.message}`);
      return { success: false, added: false, error: error.message };
    });
  }

  async getQueuePosition(fetchId) {
    try {
      const db = getDatabase();
      const active = await db.all(
        `SELECT id
         FROM link_fetch_queue
         WHERE status IN (?, ?)
         ORDER BY
           CASE status WHEN 'processing' THEN 0 ELSE 1 END,
           created_at ASC`,
        [LinkFetchQueueStatuses.PROCESSING, LinkFetchQueueStatuses.PENDING],
      );
      const idx = active.findIndex((r) => Number(r.id) === Number(fetchId));
      return idx >= 0 ? idx + 1 : 0;
    } catch (error) {
      logger.error("FETCH_QUEUE", `getQueuePosition error: ${error.message}`);
      return 0;
    }
  }

  async attachQueueMessage(fetchId, chatId, messageId) {
    const db = getDatabase();
    await db.exec(
      "UPDATE link_fetch_queue SET chat_id = ?, message_id = ? WHERE id = ?",
      [chatId, messageId, fetchId],
    );
  }

  async claimNextPending() {
    const db = getDatabase();
    // Prefer rows that already have a Telegram status message to edit.
    // Fallback: claim after a few seconds even without message_id (attach race/fail).
    const next = await db.one(
      `SELECT TOP 1 id
       FROM link_fetch_queue
       WHERE status = ?
         AND (
           message_id IS NOT NULL
           OR created_at <= DATEADD(SECOND, -8, SYSUTCDATETIME())
         )
       ORDER BY created_at ASC`,
      [LinkFetchQueueStatuses.PENDING],
    );
    if (!next?.id) return null;

    const result = await db.exec(
      `UPDATE link_fetch_queue
       SET status = ?, started_at = SYSUTCDATETIME()
       WHERE id = ? AND status = ?`,
      [
        LinkFetchQueueStatuses.PROCESSING,
        next.id,
        LinkFetchQueueStatuses.PENDING,
      ],
    );
    const changes = Number(result?.changes || 0);
    if (changes === 0) return null;

    this.clearAbort(next.id);
    return this.getById(next.id);
  }

  async cancelByUser(userId, fetchId) {
    const db = getDatabase();
    const result = await db.exec(
      `UPDATE link_fetch_queue
       SET status = ?, completed_at = SYSUTCDATETIME()
       WHERE id = ? AND user_id = ? AND status = ?`,
      [
        LinkFetchQueueStatuses.CANCELLED,
        fetchId,
        userId,
        LinkFetchQueueStatuses.PENDING,
      ],
    );
    const rowsAffected = Number(result?.changes || 0);
    if (rowsAffected === 0) {
      const row = await db.one(
        "SELECT status FROM link_fetch_queue WHERE id = ? AND user_id = ?",
        [fetchId, userId],
      );
      if (!row) return { success: false, reason: "NOT_FOUND" };
      if (row.status === LinkFetchQueueStatuses.CANCELLED) {
        return { success: false, reason: "ALREADY_CANCELLED" };
      }
      if (row.status === LinkFetchQueueStatuses.PROCESSING) {
        return { success: false, reason: "CURRENTLY_PROCESSING" };
      }
      if (
        row.status === LinkFetchQueueStatuses.READY ||
        row.status === LinkFetchQueueStatuses.STARTED
      ) {
        return { success: false, reason: "ALREADY_COMPLETED" };
      }
      return { success: false, reason: "NOT_CANCELLABLE", status: row.status };
    }
    this.requestAbort(fetchId);
    return { success: true };
  }

  async cancelByAdmin(fetchId, adminId = null) {
    const db = getDatabase();
    const row = await this.getById(fetchId);
    if (!row) return { success: false, reason: "NOT_FOUND" };

    if (
      row.status === LinkFetchQueueStatuses.CANCELLED ||
      row.status === LinkFetchQueueStatuses.FAILED ||
      row.status === LinkFetchQueueStatuses.STARTED
    ) {
      return { success: false, reason: "NOT_CANCELLABLE", status: row.status };
    }

    if (row.status === LinkFetchQueueStatuses.PROCESSING) {
      this.requestAbort(fetchId, adminId);
    }

    const result = await db.exec(
      `UPDATE link_fetch_queue
       SET status = ?, completed_at = SYSUTCDATETIME(), fail_reason = ?
       WHERE id = ? AND status IN (?, ?, ?)`,
      [
        LinkFetchQueueStatuses.CANCELLED,
        adminId != null ? `admin:${adminId}` : "admin",
        fetchId,
        LinkFetchQueueStatuses.PENDING,
        LinkFetchQueueStatuses.PROCESSING,
        LinkFetchQueueStatuses.READY,
      ],
    );
    const changes = Number(result?.changes || 0);
    if (changes === 0) {
      return { success: false, reason: "NOT_CANCELLABLE" };
    }
    return { success: true };
  }

  async markReady(fetchId, { fetchedLinkUrl, characName = null } = {}) {
    const db = getDatabase();
    await db.exec(
      `UPDATE link_fetch_queue
       SET status = ?,
           fetched_link_url = ?,
           charac_name = ?,
           completed_at = SYSUTCDATETIME(),
           fail_reason = NULL
       WHERE id = ?`,
      [
        LinkFetchQueueStatuses.READY,
        fetchedLinkUrl,
        characName,
        fetchId,
      ],
    );
    this.clearAbort(fetchId);
  }

  async markFailed(fetchId, failReason) {
    const db = getDatabase();
    await db.exec(
      `UPDATE link_fetch_queue
       SET status = ?,
           fail_reason = ?,
           completed_at = SYSUTCDATETIME()
       WHERE id = ?`,
      [LinkFetchQueueStatuses.FAILED, String(failReason || "UNKNOWN"), fetchId],
    );
    this.clearAbort(fetchId);
  }

  /** Put a processing job back on the queue (e.g. after browser crash). */
  async requeueToPending(fetchId, failReason = null) {
    const db = getDatabase();
    await db.exec(
      `UPDATE link_fetch_queue
       SET status = ?,
           started_at = NULL,
           fail_reason = ?,
           completed_at = NULL
       WHERE id = ? AND status = ?`,
      [
        LinkFetchQueueStatuses.PENDING,
        failReason ? String(failReason) : null,
        fetchId,
        LinkFetchQueueStatuses.PROCESSING,
      ],
    );
    this.clearAbort(fetchId);
  }

  async markStarted(fetchId, linkQueueId) {
    const db = getDatabase();
    const result = await db.exec(
      `UPDATE link_fetch_queue
       SET status = ?,
           link_queue_id = ?,
           completed_at = SYSUTCDATETIME()
       WHERE id = ? AND status = ?`,
      [
        LinkFetchQueueStatuses.STARTED,
        linkQueueId,
        fetchId,
        LinkFetchQueueStatuses.READY,
      ],
    );
    return Number(result?.changes || 0) > 0;
  }

  async recoverStuckProcessing() {
    try {
      const db = getDatabase();
      const stuck = await db.all(
        `SELECT id FROM link_fetch_queue WHERE status = ?`,
        [LinkFetchQueueStatuses.PROCESSING],
      );
      if (!stuck.length) {
        logger.info("FETCH_QUEUE", "No stuck fetch jobs to recover");
        return [];
      }
      for (const row of stuck) {
        await db.exec(
          `UPDATE link_fetch_queue
           SET status = ?, started_at = NULL
           WHERE id = ?`,
          [LinkFetchQueueStatuses.PENDING, row.id],
        );
        this.clearAbort(row.id);
      }
      logger.warn(
        "FETCH_QUEUE",
        `Recovered ${stuck.length} stuck processing fetch job(s) → pending`,
      );
      return stuck;
    } catch (error) {
      logger.error("FETCH_QUEUE", `recoverStuckProcessing error: ${error.message}`);
      return [];
    }
  }

  async getAdminQueueItems(page = 1, pageSize = 10) {
    try {
      const db = getDatabase();
      const safePage = Math.max(parseInt(page, 10) || 1, 1);
      const safePageSize = Math.max(parseInt(pageSize, 10) || 10, 1);
      const offset = (safePage - 1) * safePageSize;
      const statuses = [
        LinkFetchQueueStatuses.PENDING,
        LinkFetchQueueStatuses.PROCESSING,
        LinkFetchQueueStatuses.READY,
      ];

      const totalRow = await db.one(
        `SELECT COUNT(*) as cnt
         FROM link_fetch_queue
         WHERE status IN (?, ?, ?)`,
        statuses,
      );
      const items = await db.all(
        `SELECT f.id, f.user_id, f.player_id, f.status, f.created_at,
                f.fetched_link_url, f.charac_name,
                u.telegram_id, u.username
         FROM link_fetch_queue f
         JOIN users u ON u.id = f.user_id
         WHERE f.status IN (?, ?, ?)
         ORDER BY
           CASE f.status
             WHEN 'processing' THEN 0
             WHEN 'pending' THEN 1
             ELSE 2
           END,
           f.created_at ASC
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
      logger.error("FETCH_QUEUE", `getAdminQueueItems error: ${error.message}`);
      return { items: [], total: 0, page: 1, pageSize: 10, totalPages: 1 };
    }
  }
}

module.exports = new LinkFetchQueueService();
