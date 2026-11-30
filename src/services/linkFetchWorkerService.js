const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");
const { t } = require("../utils/i18n");
const {
  LinkFetchQueueStatuses,
  LINK_FETCH_IDLE_POLL_MS,
  LINK_FETCH_AUTO_ENQUEUE,
} = require("../utils/constants");
const linkFetchQueueService = require("./linkFetchQueueService");
const linkFetchBrowserService = require("./linkFetchBrowserService");
const linkQueueService = require("./linkQueueService");
const browserPoolService = require("./browserPoolService");
const { replaceMessage } = require("../utils/telegramMessages");
const { canUserUseFreeTrial } = require("../utils/freeTrial");
const { isMaintenanceModeEnabled, isAdmin } = require("../bot/middleware");
const { enqueueUserLink } = require("../handlers/user/link");

class LinkFetchWorkerService {
  constructor() {
    this.bot = null;
    this._running = false;
    this._loopPromise = null;
    this._currentFetchId = null;
  }

  get isRunning() {
    return this._running;
  }

  getCurrentFetchId() {
    return this._currentFetchId;
  }

  async init(bot) {
    this.bot = bot;
    await linkFetchBrowserService.init();
    await linkFetchQueueService.recoverStuckProcessing();
    if (this._running) return;
    this._running = true;
    this._loopPromise = this._loop();
    logger.info("LINK_FETCH_WORKER", "Fetch worker started");
  }

  async stop() {
    this._running = false;
    if (this._loopPromise) {
      await this._loopPromise.catch(() => {});
      this._loopPromise = null;
    }
    await linkFetchBrowserService.close().catch(() => {});
    logger.info("LINK_FETCH_WORKER", "Fetch worker stopped");
  }

  async _pickAnySessionAccount(excludeIds = []) {
    const db = getDatabase();
    const excluded = [
      ...new Set(excludeIds.map(Number).filter(Number.isFinite)),
    ];
    const baseSelect = `SELECT TOP 1
         id, email, session_token, session_token_expires_at,
         midas_appid, openid, player_id, midas_uid, pf, zoneid`;
    if (!excluded.length) {
      return db.one(
        `${baseSelect}
         FROM accounts
         WHERE session_token IS NOT NULL
           AND LEN(session_token) > 0
           AND session_token_expires_at IS NOT NULL
           AND session_token_expires_at > SYSUTCDATETIME()
         ORDER BY NEWID()`,
      );
    }
    const placeholders = excluded.map(() => "?").join(", ");
    return db.one(
      `${baseSelect}
       FROM accounts
       WHERE session_token IS NOT NULL
         AND LEN(session_token) > 0
         AND session_token_expires_at IS NOT NULL
         AND session_token_expires_at > SYSUTCDATETIME()
         AND id NOT IN (${placeholders})
       ORDER BY NEWID()`,
      excluded,
    );
  }

  async _invalidateExpiredFetchAccount(account) {
    if (!account?.id) return;
    try {
      const browserPoolService = require("./browserPoolService");
      await browserPoolService.invalidateSessionsAndRelogin([account]);
      logger.warn(
        "LINK_FETCH_WORKER",
        `Account #${account.id} session expired → invalidated + relogin queued`,
      );
    } catch (error) {
      logger.error(
        "LINK_FETCH_WORKER",
        `Failed to invalidate account #${account.id}: ${error.message}`,
      );
      try {
        const db = getDatabase();
        await db.exec(
          `UPDATE accounts
           SET session_token = NULL,
               session_token_expires_at = NULL,
               session_state = 'invalid_session'
           WHERE id = ?`,
          [account.id],
        );
      } catch (_) {}
    }
  }

  /**
   * Edit the existing fetch status message in place (queued → processing → ready/fail).
   * Falls back to send if edit is impossible; keeps chat_id/message_id on the row.
   */
  async _refreshMessageRefs(item) {
    try {
      const fresh = await linkFetchQueueService.getById(item.id);
      if (!fresh) return item;
      return {
        ...item,
        chat_id: fresh.chat_id != null ? fresh.chat_id : item.chat_id,
        message_id:
          fresh.message_id != null ? fresh.message_id : item.message_id,
      };
    } catch (_) {
      return item;
    }
  }

  async _updateStatusMessage(item, text, extra = {}) {
    if (!this.bot) return item;
    let statusItem = await this._refreshMessageRefs(item);
    const chatId =
      statusItem.chat_id != null ? Number(statusItem.chat_id) : null;
    if (chatId == null) return statusItem;

    const options = {
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...extra,
    };

    try {
      const sent = await replaceMessage(this.bot, {
        chatId,
        messageId:
          statusItem.message_id != null
            ? Number(statusItem.message_id)
            : null,
        text,
        options,
      });
      const newMessageId = sent?.message_id;
      if (
        newMessageId != null &&
        Number(newMessageId) !== Number(statusItem.message_id)
      ) {
        await linkFetchQueueService.attachQueueMessage(
          statusItem.id,
          chatId,
          newMessageId,
        );
        return { ...statusItem, chat_id: chatId, message_id: newMessageId };
      }
      return statusItem;
    } catch (error) {
      logger.warn(
        "LINK_FETCH_WORKER",
        `status message update failed for #${statusItem.id}: ${error.message}`,
      );
      return statusItem;
    }
  }

  async _processItem(item) {
    const fetchId = Number(item.id);
    this._currentFetchId = fetchId;
    const db = getDatabase();
    const user = await db.one(
      "SELECT id, telegram_id, language FROM users WHERE id = ?",
      [item.user_id],
    );
    const telegramId = user?.telegram_id ? String(user.telegram_id) : null;
    let statusItem = await this._refreshMessageRefs({ ...item });

    const triedAccountIds = [];
    let account = await this._pickAnySessionAccount(triedAccountIds);
    if (!account?.session_token) {
      await linkFetchQueueService.markFailed(fetchId, "NO_SESSION_ACCOUNT");
      if (telegramId) {
        const msg = await t(telegramId, "fetch.no_session_account");
        await this._updateStatusMessage(statusItem, msg, {
          reply_markup: { inline_keyboard: [] },
        });
      }
      return;
    }

    if (telegramId) {
      const progress = await t(telegramId, "fetch.processing", {
        playerId: String(item.player_id),
      });
      statusItem = await this._updateStatusMessage(statusItem, progress, {
        reply_markup: { inline_keyboard: [] },
      });
    }

    // Try a few session accounts if getSaasLoginData says expired.
    const maxAccountTries = 3;
    let result = null;

    for (let tryIdx = 0; tryIdx < maxAccountTries; tryIdx++) {
      if (!account?.session_token) break;
      if (linkFetchQueueService.shouldAbort(fetchId)) {
        await linkFetchQueueService.markFailed(fetchId, "CANCELLED");
        return;
      }

      triedAccountIds.push(Number(account.id));
      logger.info(
        "LINK_FETCH_WORKER",
        `Using account #${account.id} for fetch #${fetchId} (try ${tryIdx + 1}/${maxAccountTries})`,
      );

      try {
        await linkFetchBrowserService.ensureAlive();
      } catch (error) {
        logger.error(
          "LINK_FETCH_WORKER",
          `Browser revive failed before fetch #${fetchId}: ${error.message}`,
        );
        await linkFetchQueueService.requeueToPending(
          fetchId,
          "BROWSER_REVIVE_FAILED",
        );
        await new Promise((r) => setTimeout(r, 3000));
        return;
      }

      result = await linkFetchBrowserService.fetchShortLinkForPlayerId(
        item.player_id,
        {
          sessionToken: account.session_token,
          account,
          shouldAbort: () => linkFetchQueueService.shouldAbort(fetchId),
        },
      );

      if (result?.ok) break;

      if (result?.reason === "SESSION_EXPIRED") {
        await this._invalidateExpiredFetchAccount(account);
        account = await this._pickAnySessionAccount(triedAccountIds);
        if (!account?.session_token) {
          logger.warn(
            "LINK_FETCH_WORKER",
            `Fetch #${fetchId}: no more live sessions after expiry`,
          );
          break;
        }
        logger.info(
          "LINK_FETCH_WORKER",
          `Fetch #${fetchId}: retrying with another account after SESSION_EXPIRED`,
        );
        continue;
      }

      // NO_HELP_LINK / HELP_LIST_TIMEOUT / other failures: fail this fetch (no account hop).
      break;
    }

    const fresh = await linkFetchQueueService.getById(fetchId);
    if (
      !fresh ||
      fresh.status === LinkFetchQueueStatuses.CANCELLED ||
      result?.reason === "ABORTED"
    ) {
      if (fresh && fresh.status === LinkFetchQueueStatuses.PROCESSING) {
        await linkFetchQueueService.markFailed(fetchId, "CANCELLED");
      }
      return;
    }

    if (!result?.ok) {
      logger.warn(
        "LINK_FETCH_WORKER",
        `Fetch #${fetchId} failed reason=${result?.reason || "UNKNOWN"} msg=${result?.msg || ""}`,
      );

      // Browser died — reopen and put job back so the queue keeps moving.
      if (
        result?.reason === "BROWSER_CLOSED" ||
        (result?.reason === "BROWSER_ERROR" &&
          /has been closed|target closed/i.test(String(result.msg || "")))
      ) {
        logger.warn(
          "LINK_FETCH_WORKER",
          `Fetch #${fetchId} browser closed — revive + requeue`,
        );
        try {
          await linkFetchBrowserService.revive();
        } catch (error) {
          logger.error(
            "LINK_FETCH_WORKER",
            `Revive after close failed: ${error.message}`,
          );
        }
        await linkFetchQueueService.requeueToPending(
          fetchId,
          result.reason || "BROWSER_CLOSED",
        );
        await new Promise((r) => setTimeout(r, 2000));
        return;
      }

      if (result?.reason === "SESSION_EXPIRED") {
        await linkFetchQueueService.markFailed(fetchId, "SESSION_EXPIRED");
        if (telegramId) {
          const msg = await t(telegramId, "fetch.session_expired", {
            playerId: String(item.player_id),
          });
          await this._updateStatusMessage(statusItem, msg, {
            reply_markup: { inline_keyboard: [] },
          });
        }
        return;
      }

      await linkFetchQueueService.markFailed(
        fetchId,
        result?.reason || "UNKNOWN",
      );
      if (telegramId) {
        const key =
          result?.reason === "INVALID_PLAYER_ID"
            ? "fetch.invalid_player_id"
            : result?.reason === "NO_ACTIVE_HELP_EVENT"
              ? "fetch.no_active_help"
              : result?.reason === "HELP_EXPIRED"
                ? "fetch.help_expired"
                : result?.reason === "SWITCH_BTN_NOT_FOUND" ||
                    result?.reason === "SAAS_LOGIN_TIMEOUT" ||
                    result?.reason === "SAAS_LOGIN_FAILED"
                  ? "fetch.session_ui_failed"
                  : "fetch.failed";
        const msg = await t(telegramId, key, {
          playerId: String(item.player_id),
        });
        await this._updateStatusMessage(statusItem, msg, {
          reply_markup: { inline_keyboard: [] },
        });
      }
      return;
    }

    await linkFetchQueueService.markReady(fetchId, {
      fetchedLinkUrl: result.shortLink,
      characName: result.characName || null,
    });

    const batchUc = Number(result.batchUc || 0);
    const couponCount = Number(result.couponCount || 0);
    if (batchUc > 0 && item.user_id) {
      try {
        await db.exec(
          "UPDATE users SET uc_balance = uc_balance + ? WHERE id = ?",
          [batchUc, item.user_id],
        );
        logger.info(
          "LINK_FETCH_WORKER",
          `Fetch #${fetchId}: credited ${batchUc} UC from ${couponCount} coupon(s)`,
        );
      } catch (error) {
        logger.warn(
          "LINK_FETCH_WORKER",
          `Fetch #${fetchId}: UC credit failed: ${error.message}`,
        );
      }
    }

    if (telegramId) {
      let accountName = result.characName || "—";
      try {
        accountName = decodeURIComponent(accountName);
      } catch (_) {}

      const autoEnqueue = Boolean(LINK_FETCH_AUTO_ENQUEUE);
      const readyKey = autoEnqueue
        ? couponCount > 0
          ? "fetch.ready_with_uc"
          : "fetch.ready"
        : couponCount > 0
          ? "fetch.ready_with_uc_manual"
          : "fetch.ready_manual";
      const readyMsg = await t(telegramId, readyKey, {
        playerId: String(item.player_id),
        accountName,
        linkUrl: result.shortLink,
        couponCount,
        batchUc,
      });

      if (!autoEnqueue) {
        const startBtn = await t(telegramId, "fetch.start_process_btn");
        await this._updateStatusMessage(statusItem, readyMsg, {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: String(startBtn),
                  callback_data: `fetch:start:${fetchId}`,
                },
              ],
            ],
          },
        });
        return;
      }

      // Keep the ready message (no Start process button).
      statusItem = await this._updateStatusMessage(statusItem, readyMsg, {
        reply_markup: { inline_keyboard: [] },
      });

      // Auto-add to visit queue without replacing the ready message.
      try {
        if (
          (await isMaintenanceModeEnabled()) &&
          !isAdmin(telegramId)
        ) {
          const stopped = await t(telegramId, "fetch.service_stopped");
          await this.bot.sendMessage(Number(statusItem.chat_id), stopped, {
            parse_mode: "HTML",
          });
          return;
        }
        if (!browserPoolService.isRunning) {
          const stopped = await t(telegramId, "fetch.service_stopped");
          await this.bot.sendMessage(Number(statusItem.chat_id), stopped, {
            parse_mode: "HTML",
          });
          return;
        }

        const userRow = await db.one(
          "SELECT id, telegram_id, language FROM users WHERE id = ?",
          [item.user_id],
        );
        if (!userRow) return;

        const [trialEligible, allowance] = await Promise.all([
          canUserUseFreeTrial(userRow.id),
          linkQueueService.getUserQueueAllowance(userRow.id),
        ]);
        const skipDecrement =
          Number(item.skip_decrement) === 1 || trialEligible;

        const enqueued = await enqueueUserLink(this.bot, {
          chatId: Number(statusItem.chat_id),
          telegramId,
          user: userRow,
          linkUrl: String(result.shortLink),
          skipDecrement,
          hasInfinite: Boolean(allowance.infinite),
          remaining: allowance.remainingLinks,
          messageId: null,
          skipStatusMessage: true,
          fetchedForPlayerId: String(item.player_id),
        });

        if (!enqueued.ok) {
          logger.warn(
            "LINK_FETCH_WORKER",
            `Fetch #${fetchId}: auto-enqueue failed reason=${enqueued.queueResult?.reason || "unknown"}`,
          );
          const fail = await t(telegramId, "fetch.start_failed");
          await this.bot.sendMessage(Number(statusItem.chat_id), fail, {
            parse_mode: "HTML",
          });
          return;
        }

        const linkId = enqueued.queueResult?.linkId;
        await linkFetchQueueService.markStarted(fetchId, linkId);
        logger.info(
          "LINK_FETCH_WORKER",
          `Fetch #${fetchId}: auto-started → link_queue #${linkId}`,
        );
      } catch (error) {
        logger.error(
          "LINK_FETCH_WORKER",
          `Fetch #${fetchId}: auto-enqueue error: ${error.message}`,
        );
        try {
          const fail = await t(telegramId, "fetch.start_failed");
          await this.bot.sendMessage(Number(statusItem.chat_id), fail, {
            parse_mode: "HTML",
          });
        } catch (_) {}
      }
    } else if (LINK_FETCH_AUTO_ENQUEUE) {
      // No telegram chat — still try to queue if we can resolve the user.
      try {
        const userRow = await db.one(
          "SELECT id, telegram_id, language FROM users WHERE id = ?",
          [item.user_id],
        );
        if (!userRow?.telegram_id || !browserPoolService.isRunning) return;
        const [trialEligible, allowance] = await Promise.all([
          canUserUseFreeTrial(userRow.id),
          linkQueueService.getUserQueueAllowance(userRow.id),
        ]);
        const enqueued = await enqueueUserLink(this.bot, {
          chatId: Number(userRow.telegram_id),
          telegramId: String(userRow.telegram_id),
          user: userRow,
          linkUrl: String(result.shortLink),
          skipDecrement:
            Number(item.skip_decrement) === 1 || trialEligible,
          hasInfinite: Boolean(allowance.infinite),
          remaining: allowance.remainingLinks,
          skipStatusMessage: true,
          fetchedForPlayerId: String(item.player_id),
        });
        if (enqueued.ok) {
          await linkFetchQueueService.markStarted(
            fetchId,
            enqueued.queueResult?.linkId,
          );
        }
      } catch (_) {}
    }
  }

  async _loop() {
    while (this._running) {
      try {
        // Keep Chromium warm even when the queue is idle.
        await linkFetchBrowserService.ensureAlive().catch((error) => {
          logger.warn(
            "LINK_FETCH_WORKER",
            `idle browser keepalive failed: ${error.message}`,
          );
        });

        const item = await linkFetchQueueService.claimNextPending();
        if (!item) {
          await new Promise((r) => setTimeout(r, LINK_FETCH_IDLE_POLL_MS));
          continue;
        }
        logger.info(
          "LINK_FETCH_WORKER",
          `Processing fetch #${item.id} player=${item.player_id}`,
        );
        await this._processItem(item);
      } catch (error) {
        logger.error("LINK_FETCH_WORKER", `loop error: ${error.message}`);
        try {
          await linkFetchBrowserService.revive();
        } catch (_) {}
        await new Promise((r) => setTimeout(r, LINK_FETCH_IDLE_POLL_MS));
      } finally {
        this._currentFetchId = null;
      }
    }
  }
}

module.exports = new LinkFetchWorkerService();
