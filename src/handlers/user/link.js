const linkQueueService = require("../../services/linkQueueService");
const browserPoolService = require("../../services/browserPoolService");
const userService = require("../../services/userService");
const { canUserUseFreeTrial } = require("../../utils/freeTrial");
const { clearState, isMaintenanceModeEnabled, isAdmin } = require("../../bot/middleware");
const { APPROVED, UC_COLLECT_STATUS } = require("../../utils/constants");
const { t } = require("../../utils/i18n");
const { getDatabase } = require("../../database/db");
const { notifyAdmins } = require("../../utils/notifyAdmins");
const ucCollectService = require("../../services/ucCollectService");
const {
  buildUcCollectedMessage,
  buildUcCollectedMessageEn,
} = require("../../utils/visitMessageFormat");
const {
  replaceMessage,
  runInBackground,
} = require("../../utils/telegramMessages");
const logger = require("../../utils/logger");

const MIDASBUY_LINK_REGEX =
  /https:\/\/www\.midasbuy\.com\/frontend\/api\/midasbuy\/v1\/[^\s]+/i;

function escapeHtmlAttr(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function safeAnswerCallbackQuery(bot, queryId, text, showAlert = false) {
  try {
    await bot.answerCallbackQuery(queryId, text, showAlert);
  } catch (error) {
    logger.warn("LINK", `answerCallbackQuery skipped: ${error.message}`);
  }
}

async function enqueueUserLink(bot, {
  chatId,
  telegramId,
  user,
  linkUrl,
  skipDecrement,
  hasInfinite,
  remaining,
  reviewOfQueueId = null,
  messageId = null,
  /** When true, do not edit/send a visit-queue status message (keep caller's message). */
  skipStatusMessage = false,
  /** Player ID when the link came from the fetch queue instead of the user. */
  fetchedForPlayerId = null,
}) {
  const queueResult = await linkQueueService.addLinkToQueue(
    user.id,
    linkUrl,
    {
      skipDecrement,
      allowDuringMaintenance: isAdmin(telegramId),
      reviewOfQueueId,
    },
  );

  if (!queueResult.success || !queueResult.added) {
    return { ok: false, queueResult };
  }

  let sentMsg = null;
  let resolvedMessageId = null;

  if (!skipStatusMessage) {
    const [position, cancelBtnText] = await Promise.all([
      linkQueueService.getQueuePosition(queueResult.linkId),
      t(telegramId, "link.cancel_btn"),
    ]);
    const queueState = browserPoolService.getQueueWaitState();
    const queueStatus = await t(telegramId, queueState.key, queueState.vars);
    const queuePositionMsg = await t(telegramId, "link.queued", {
      position: String(position || queueResult.queuePosition || 1),
      queueStatus,
    });

    const replyMarkup = {
      inline_keyboard: [
        [
          {
            text: String(cancelBtnText),
            callback_data: `link:cancel:${queueResult.linkId}`,
          },
        ],
      ],
    };

    try {
      sentMsg = await replaceMessage(bot, {
        chatId,
        messageId: messageId != null ? Number(messageId) : null,
        text: queuePositionMsg,
        options: {
          parse_mode: "HTML",
          reply_markup: replyMarkup,
        },
      });
    } catch (sendErr) {
      logger.warn("LINK", `queue status message failed: ${sendErr.message}`);
    }

    resolvedMessageId =
      sentMsg?.message_id != null
        ? Number(sentMsg.message_id)
        : messageId != null
          ? Number(messageId)
          : null;
  }

  try {
    await browserPoolService.addToQueue(
      queueResult.linkId,
      linkUrl,
      user.id,
      Boolean(queueResult.skipDecrement),
      chatId,
      resolvedMessageId,
    );
  } catch (queueErr) {
    logger.warn("LINK", `addToQueue failed: ${queueErr.message}`);
  }

  if (resolvedMessageId) {
    setImmediate(async () => {
      try {
        await browserPoolService.attachQueueMessage(
          queueResult.linkId,
          chatId,
          resolvedMessageId,
        );
      } catch (attachErr) {
        logger.warn("LINK", `attachQueueMessage failed: ${attachErr.message}`);
      }
    });
  }
  runInBackground("linkQueueAdminNotification", async () => {
    try {
      const db = getDatabase();
      const [linkUser, adminPosition, totalInQueue] = await Promise.all([
        db.one(
          "SELECT telegram_id, username, full_name FROM users WHERE id = ?",
          [user.id],
        ),
        linkQueueService.getQueuePosition(queueResult.linkId),
        linkQueueService.getTotalPendingCount(),
      ]);

      const linkType = hasInfinite
        ? "Infinite"
        : queueResult.skipDecrement
          ? "Free"
          : "Paid";
      const remainingDisplay = hasInfinite ? "♾️" : String(remaining);

      const sourceLine = fetchedForPlayerId
        ? `🆔 Source: <b>Fetched by bot</b> from player ID <code>${fetchedForPlayerId}</code>\n`
        : "";

      await notifyAdmins(
        bot,
        `🔗 <b>New Link in Queue</b>\n\n` +
          `👤 User: @${linkUser?.username || linkUser?.telegram_id} (ID: <code>${linkUser?.telegram_id}</code>)\n` +
          sourceLine +
          `🔗 Link: <a href="${escapeHtmlAttr(linkUrl)}">${escapeHtmlAttr(linkUrl)}</a>\n` +
          `📍 Position: <b>#${adminPosition}</b>\n` +
          `📊 Total in queue: <b>${totalInQueue}</b>\n` +
          `🔗 Remaining links: <b>${remainingDisplay}</b>\n` +
          `📎 Type: <b>${linkType}</b>`,
      );
    } catch (adminErr) {
      logger.warn("LINK", `Admin notification failed: ${adminErr.message}`);
    }
  });

  return { ok: true, queueResult, sentMsg };
}

async function handleQueueReject(bot, chatId, telegramId, queueResult, remaining, allowance) {
  if (queueResult.reason === "MAINTENANCE") {
    const maintenanceMsg = await t(telegramId, "maintenance.active");
    const contactBtnText = await t(telegramId, "btn_message_admin");
    bot.sendMessage(chatId, maintenanceMsg, {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: contactBtnText, url: "https://t.me/Gamers_pay" }],
        ],
      },
    });
    return;
  }

  if (queueResult.reason === "LINK_ALREADY_COMPLETED") {
    const alreadyMsg = await t(telegramId, "link.already_processed_60");
    bot.sendMessage(chatId, alreadyMsg, { parse_mode: "HTML" });
    return;
  }

  if (queueResult.reason === "LINK_ALREADY_IN_QUEUE") {
    const inQueueMsg = await t(telegramId, "link.already_in_queue");
    bot.sendMessage(chatId, inQueueMsg, { parse_mode: "HTML" });
    return;
  }

  if (queueResult.reason === "LINK_QUEUE_DUP_LIMIT") {
    const dupMsg = await t(telegramId, "link.queue_dup_limit");
    bot.sendMessage(chatId, dupMsg, { parse_mode: "HTML" });
    return;
  }

  if (queueResult.reason === "QUEUE_LIMIT_REACHED") {
    const limitMsg = await t(telegramId, "link.queue_limit_reached", {
      remainingLinks: String(queueResult.remainingLinks ?? remaining),
      queuedLinks: String(queueResult.queuedLinks ?? allowance.queuedLinks),
    });
    bot.sendMessage(chatId, limitMsg, { parse_mode: "HTML" });
    return;
  }

  if (queueResult.reason === "QUEUE_ADD_IN_PROGRESS") {
    const inProgressMsg = await t(telegramId, "link.queue_add_in_progress");
    bot.sendMessage(chatId, inProgressMsg, { parse_mode: "HTML" });
    return;
  }

  const errMsg = await t(telegramId, "link_queue_error");
  bot.sendMessage(chatId, errMsg, { parse_mode: "HTML" });
}

async function handleMidasbuyLink(bot, msg, linkUrl) {
  try {
    const chatId = msg.chat.id;
    const telegramId = String(msg.from.id);

    if ((await isMaintenanceModeEnabled()) && !isAdmin(telegramId)) {
      const maintenanceMsg = await t(telegramId, "maintenance.active");
      const contactBtnText = await t(telegramId, "btn_message_admin");
      bot.sendMessage(chatId, maintenanceMsg, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: contactBtnText, url: "https://t.me/Gamers_pay" }],
          ],
        },
      });
      return;
    }

    const user = await userService.getUserById(telegramId);

    if (!user || user.approved !== APPROVED) return;

    clearState(telegramId);

    if (!browserPoolService.isRunning) {
      const poolDownMsg = await t(telegramId, "pool.service_down_submit");
      bot.sendMessage(chatId, poolDownMsg, { parse_mode: "HTML" });
      return;
    }

    const [trialEligible, allowance] = await Promise.all([
      canUserUseFreeTrial(user.id),
      linkQueueService.getUserQueueAllowance(user.id),
    ]);
    const remaining = allowance.remainingLinks;
    const hasInfinite = Boolean(allowance.infinite);
    // Only free if trial is still live with remaining allowance (not a stale hint).
    const skipDecrement =
      trialEligible && Number(allowance.availableTrialLinks || 0) > 0;

    if (remaining <= 0 && !skipDecrement && !hasInfinite) {
      const noLinksMsg = await t(telegramId, "link.no_links_remaining");
      bot.sendMessage(chatId, noLinksMsg, { parse_mode: "HTML" });
      return;
    }

    if (
      !skipDecrement &&
      !hasInfinite &&
      allowance.availableLinks <= 0
    ) {
      const limitMsg = await t(telegramId, "link.queue_limit_reached", {
        remainingLinks: String(allowance.remainingLinks),
        queuedLinks: String(allowance.queuedLinks),
      });
      bot.sendMessage(chatId, limitMsg, { parse_mode: "HTML" });
      return;
    }

    if (skipDecrement && Number(allowance.availableTrialLinks || 0) <= 0) {
      if (!hasInfinite && allowance.availableLinks <= 0) {
        const noLinksMsg = await t(telegramId, "link.no_links_remaining");
        bot.sendMessage(chatId, noLinksMsg, { parse_mode: "HTML" });
        return;
      }
    }

    const result = await enqueueUserLink(bot, {
      chatId,
      telegramId,
      user,
      linkUrl,
      skipDecrement,
      hasInfinite,
      remaining,
    });

    if (!result.ok) {
      await handleQueueReject(
        bot,
        chatId,
        telegramId,
        result.queueResult,
        remaining,
        allowance,
      );
    }
  } catch (error) {
    logger.error("LINK", `handleMidasbuyLink error: ${error.message}`);
  }
}

async function handleCancelLink(bot, query) {
  try {
    const telegramId = String(query.from.id);
    const data = query.data;
    const parts = data.split(":");
    if (parts.length < 3 || parts[0] !== "link" || parts[1] !== "cancel")
      return;

    const queueId = parseInt(parts[2], 10);
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const cancelResult = await linkQueueService.cancelLink(user.id, queueId);

    if (!cancelResult.success) {
      if (cancelResult.reason === "ALREADY_CANCELLED") {
        const alreadyMsg = await t(telegramId, "link.already_cancelled");
        await safeAnswerCallbackQuery(bot, query.id, alreadyMsg, true);
        return;
      }
      if (cancelResult.reason === "ALREADY_COMPLETED") {
        const completedMsg = await t(telegramId, "link.already_completed");
        await safeAnswerCallbackQuery(bot, query.id, completedMsg, true);
        return;
      }
      if (cancelResult.reason === "CURRENTLY_PROCESSING") {
        const processingMsg = await t(
          telegramId,
          "link.currently_processing_cannot_cancel",
        );
        await safeAnswerCallbackQuery(bot, query.id, processingMsg, true);
        return;
      }
      if (cancelResult.reason === "NOT_FOUND") {
        const notFoundMsg = await t(telegramId, "link.not_found");
        await safeAnswerCallbackQuery(bot, query.id, notFoundMsg, true);
        return;
      }
      const cannotMsg = await t(telegramId, "link.cannot_cancel_status");
      await safeAnswerCallbackQuery(bot, query.id, cannotMsg, true);
      return;
    }

    const cancelMsg = await t(telegramId, "link.cancel_success_detail");
    await replaceMessage(bot, {
      chatId: query.message.chat.id,
      messageId: query.message.message_id,
      text: cancelMsg,
      options: { parse_mode: "HTML" },
    });
    const cancelledAnswerMsg = await t(telegramId, "link.cancelled_answer");
    await safeAnswerCallbackQuery(bot, query.id, cancelledAnswerMsg);

    await notifyAdmins(
      bot,
      `❌ <b>Link Cancelled</b>\n\n` +
        `👤 User: @${user?.username || user?.telegram_id} (ID: <code>${user?.telegram_id}</code>)\n` +
        `🔗 Link ID: <b>#${queueId}</b>\n` +
        `📊 Status: <b>Cancelled</b>`,
    );
  } catch (error) {
    logger.error("LINK", `handleCancelLink error: ${error.message}`);
    await safeAnswerCallbackQuery(bot, query.id, "Error cancelling link", true);
  }
}

async function handleCollectUc(bot, query) {
  try {
    const telegramId = String(query.from.id);
    const parts = String(query.data || "").split(":");
    if (parts.length < 3 || parts[0] !== "link" || parts[1] !== "collect_uc") {
      return;
    }
    const queueId = parseInt(parts[2], 10);
    if (!Number.isFinite(queueId)) {
      await safeAnswerCallbackQuery(bot, query.id, "Invalid link", true);
      return;
    }

    const user = await userService.getUserById(telegramId);
    if (!user || user.approved !== APPROVED) {
      await safeAnswerCallbackQuery(bot, query.id, "Not allowed", true);
      return;
    }

    const db = getDatabase();
    const linkRow = await db.one(
      `SELECT id, user_id, status, completed_visits, account_name,
              customer_player_id, uc_collect_status
       FROM link_queue WHERE id = ? AND user_id = ?`,
      [queueId, user.id],
    );
    if (!linkRow) {
      const notFoundMsg = await t(telegramId, "link.not_found");
      await safeAnswerCallbackQuery(bot, query.id, notFoundMsg, true);
      return;
    }

    if (linkRow.uc_collect_status === UC_COLLECT_STATUS.COLLECTED) {
      const alreadyMsg = await t(telegramId, "link.uc_already_collected");
      await safeAnswerCallbackQuery(bot, query.id, alreadyMsg, true);
      return;
    }
    if (linkRow.uc_collect_status === UC_COLLECT_STATUS.COLLECTING) {
      const busyMsg = await t(telegramId, "link.uc_collect_in_progress");
      await safeAnswerCallbackQuery(bot, query.id, busyMsg, true);
      return;
    }

    await safeAnswerCallbackQuery(bot, query.id, "🕦");

    const collect = await ucCollectService.collectUcForQueue({
      queueId,
      userId: user.id,
    });

    if (collect.already) {
      const alreadyMsg = await t(telegramId, "link.uc_already_collected");
      if (query.message?.chat?.id && query.message?.message_id) {
        await bot.sendMessage(query.message.chat.id, alreadyMsg, {
          parse_mode: "HTML",
        });
      }
      return;
    }

    if (!collect.ok) {
      const failMsg = await t(telegramId, "link.uc_collect_failed");
      const chatId = query.message?.chat?.id;
      if (chatId) {
        await bot.sendMessage(chatId, failMsg, {
          parse_mode: "HTML",
        });
      }
      return;
    }

    const collectedPayload = {
      queueId,
      user,
      telegramId,
      couponCount: collect.couponCount || collect.okCount || 0,
      batchUc: collect.batchUc || 0,
    };
    const collectedMsg = await buildUcCollectedMessage(
      telegramId,
      collectedPayload,
    );

    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    if (chatId) {
      await bot.sendMessage(chatId, collectedMsg, { parse_mode: "HTML" });
    }
    if (chatId && messageId) {
      await bot
        .editMessageReplyMarkup(
          { inline_keyboard: [] },
          { chat_id: chatId, message_id: messageId },
        )
        .catch(() => {});
    }

    await notifyAdmins(bot, buildUcCollectedMessageEn(collectedPayload));
  } catch (error) {
    logger.error("LINK", `handleCollectUc error: ${error.message}`);
    await safeAnswerCallbackQuery(bot, query.id, "Error", true);
  }
}

async function handleDisabledLegacyLinkCallback(bot, query) {
  try {
    await safeAnswerCallbackQuery(
      bot,
      query.id,
      "This action is no longer available",
      true,
    );
  } catch (error) {
    logger.error(
      "LINK",
      `disabled legacy link callback error: ${error.message}`,
    );
  }
}

function register(bot) {
  bot.on("message", async (msg) => {
    if (!msg.text || msg.text.startsWith("/")) return;

    const match = msg.text.match(MIDASBUY_LINK_REGEX);
    if (match) {
      await handleMidasbuyLink(bot, msg, match[0]);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data) return;
    if (query.data.startsWith("link:cancel:")) {
      await handleCancelLink(bot, query);
    } else if (query.data.startsWith("link:collect_uc:")) {
      await handleCollectUc(bot, query);
    } else if (query.data.startsWith("link:complete_visits:")) {
      await handleDisabledLegacyLinkCallback(bot, query);
    }
  });
}

module.exports = { register, MIDASBUY_LINK_REGEX, enqueueUserLink };
