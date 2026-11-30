const { getDatabase } = require("../../database/db");
const settingsService = require("../../services/settingsService");
const {
  getState,
  setState,
  clearState,
  isAdmin,
} = require("../../bot/middleware");
const { t } = require("../../utils/i18n");
const {
  isTrialActive,
  getTrialLinkLimit,
  getTrialStartedAt,
  endFreeTrialNow,
  startFreeTrialRun,
  setTrialEndedListener,
  parseSettingDate,
} = require("../../utils/freeTrial");
const { cancelKeyboard } = require("../../utils/keyboards");
const { getInputExample } = require("../../utils/inputExamples");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const {
  getReachableApprovedUsers,
  sendToUser,
} = require("../../utils/telegramDelivery");
const { keyboardTextsMatch } = require("../../utils/customEmoji");

/** @type {ReturnType<typeof setTimeout> | null} */
let freeTrialTimeout = null;
let freeTrialGeneration = 0;

function adminFreeTrialActiveKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "⏹ Stop Free Trial",
            callback_data: "admin:freetrial_stop",
            style: "danger",
          },
        ],
        [
          {
            text: "❌ Close",
            callback_data: "admin:freetrial_close",
          },
        ],
      ],
    },
  };
}

async function formatTrialDuration(telegramId, totalMinutes) {
  return t(telegramId, "duration.minutes", {
    count: String(totalMinutes),
  });
}

async function broadcastToApprovedUsers(bot, buildMessage) {
  const users = await getReachableApprovedUsers();
  let sent = 0;
  for (const user of users) {
    try {
      const text = await buildMessage(user.telegram_id);
      if (await sendToUser(bot, user.telegram_id, text, { parse_mode: "HTML" })) {
        sent++;
      }
    } catch (error) {
      logger.warn(
        "FREE_TRIAL",
        `Failed to notify user ${user.telegram_id}: ${error.message}`,
      );
    }
  }
  return sent;
}

const MAX_TIMEOUT_MS = 2147483647;

function scheduleTrialEnd(bot, delayMs) {
  clearScheduledTrialEnd();
  const generation = ++freeTrialGeneration;
  const wait = Math.max(0, Number(delayMs) || 0);
  const chunk = Math.min(wait, MAX_TIMEOUT_MS);

  freeTrialTimeout = setTimeout(async () => {
    try {
      if (generation !== freeTrialGeneration) return;
      freeTrialTimeout = null;

      const remaining = wait - chunk;
      if (remaining > 0) {
        scheduleTrialEnd(bot, remaining);
        return;
      }

      await endFreeTrialNow({ reason: "scheduled" });
      logger.info("FREE_TRIAL", "Free trial scheduled end ran");
    } catch (e) {
      logger.error("FREE_TRIAL", `Error ending trial: ${e.message}`);
    }
  }, chunk);
}

async function restoreScheduledTrialEnd(bot) {
  const enabled = await settingsService.getSetting("free_trial_enabled");
  if (enabled !== "1") return;

  const expiry = await settingsService.getSetting("free_trial_expiry");
  const expiryDate = parseSettingDate(expiry);
  if (!expiryDate) {
    await endFreeTrialNow({ reason: "missing_expiry" });
    return;
  }

  const delayMs = expiryDate.getTime() - Date.now();
  if (delayMs <= 0) {
    await endFreeTrialNow({ reason: "expired" });
    return;
  }

  scheduleTrialEnd(bot, delayMs);
  logger.info(
    "FREE_TRIAL",
    `Restored trial end timer in ${Math.ceil(delayMs / 1000)}s`,
  );
}

function clearScheduledTrialEnd() {
  if (freeTrialTimeout) {
    clearTimeout(freeTrialTimeout);
    freeTrialTimeout = null;
  }
}

async function showActiveFreeTrialMenu(bot, chatId, query = null) {
  const expiry = await settingsService.getSetting("free_trial_expiry");
  const linkLimit = await getTrialLinkLimit();
  const startedAt = await getTrialStartedAt();

  let message = `🎁 <b>Free Trial is ON</b>\n\n`;
  if (startedAt) {
    message += `🕐 Started: <code>${startedAt.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC")}</code>\n`;
  }
  if (expiry) {
    message += `⏱ Ends: <code>${String(expiry).replace("T", " ").replace("Z", " UTC")}</code>\n`;
  }
  message += `🔗 Links per user: <b>${linkLimit}</b>\n\n`;
  message += `You can stop it manually before time or usage limits end.`;

  const opts = {
    parse_mode: "HTML",
    ...adminFreeTrialActiveKeyboard(),
  };

  if (query?.message) {
    await replaceMessage(bot, {
      chatId,
      messageId: query.message.message_id,
      text: message,
      options: opts,
    });
    bot.answerCallbackQuery(query.id);
  } else {
    await bot.sendMessage(chatId, message, opts);
  }
}

async function sendFreeTrialPrompt(bot, chatId, adminId, query = null) {
  if (await isTrialActive()) {
    await showActiveFreeTrialMenu(bot, chatId, query);
    return false;
  }

  setState(adminId, "WAITING_FREE_TRIAL_DURATION");
  const promptMsg = `🎁 Send free trial duration\nFormat: 30m or 2h\n\n🔤 Example: ${getInputExample("free_trial_duration")}`;
  bot.sendMessage(
    chatId,
    promptMsg,
    cancelKeyboard("en", "admin:freetrial_cancel"),
  );
  return true;
}

async function stopFreeTrialManually(bot, chatId, query = null) {
  if (!(await isTrialActive())) {
    if (query) {
      return bot.answerCallbackQuery(query.id, "Free trial is not active", true);
    }
    await bot.sendMessage(chatId, "⚠️ Free trial is not active.");
    return;
  }

  clearScheduledTrialEnd();
  freeTrialGeneration += 1;
  await endFreeTrialNow({ reason: "manual", notify: false });

  const notified = await broadcastToApprovedUsers(bot, (userTelegramId) =>
    t(userTelegramId, "freetrial.manually_closed"),
  );

  logger.info("FREE_TRIAL", "Free trial stopped manually by admin");

  const text =
    `⏹ Free trial stopped manually.\n` +
    `📢 Notified ${notified} users.`;
  if (query?.message) {
    await replaceMessage(bot, {
      chatId,
      messageId: query.message.message_id,
      text,
    });
    bot.answerCallbackQuery(query.id, "Stopped");
  } else {
    await bot.sendMessage(chatId, text);
  }
}

async function enableFreeTrial(bot, chatId, telegramId, totalMinutes, linkLimit) {
  const now = new Date();
  const endsAt = new Date(now.getTime() + totalMinutes * 60000);
  const endsAtString = endsAt.toISOString();
  const startedAtString = now.toISOString();

  const db = getDatabase();
  await db.exec("DELETE FROM free_trial");
  await db.exec("INSERT INTO free_trial (active, ends_at) VALUES (?, ?)", [
    1,
    endsAtString,
  ]);

  await settingsService.setSetting("free_trial_enabled", "1");
  await settingsService.setSetting("free_trial_expiry", endsAtString);
  await settingsService.setSetting("free_trial_started_at", startedAtString);
  await settingsService.setSetting("free_trial_links", String(linkLimit));

  try {
    await startFreeTrialRun({
      startedAt: now,
      endsAt,
      linkLimit,
    });
  } catch (error) {
    logger.error("FREE_TRIAL", `startFreeTrialRun error: ${error.message}`);
  }

  logger.info(
    "FREE_TRIAL",
    `Free trial set for ${totalMinutes} minutes, ${linkLimit} links/user, ends at ${endsAtString}`,
  );

  clearState(telegramId);

  const notified = await broadcastToApprovedUsers(
    bot,
    async (userTelegramId) => {
      const durationText = await formatTrialDuration(
        userTelegramId,
        totalMinutes,
      );
      return t(userTelegramId, "freetrial.notification", {
        duration: durationText,
        links: String(linkLimit),
      });
    },
  );

  bot.sendMessage(
    chatId,
    `✅ Free trial set for ${totalMinutes} minutes with ${linkLimit} free link(s) per user!\n📢 Notified ${notified} users (each in their language).`,
  );

  scheduleTrialEnd(bot, totalMinutes * 60 * 1000);
}

async function register(bot) {
  setTrialEndedListener(async ({ reason }) => {
    if (String(reason || "") === "manual") return;
    const sent = await broadcastToApprovedUsers(bot, (userTelegramId) =>
      t(userTelegramId, "freetrial.ended"),
    );
    logger.info(
      "FREE_TRIAL",
      `Free trial ended notice sent to ${sent} approved user(s) (reason=${reason})`,
    );
  });

  restoreScheduledTrialEnd(bot).catch((error) => {
    logger.error(
      "FREE_TRIAL",
      `restoreScheduledTrialEnd error: ${error.message}`,
    );
  });

  bot.on("callback_query", async (query) => {
    if (!query.data) return;

    if (query.data === "admin:freetrial_cancel") {
      clearState(query.from.id);
      await replaceMessage(bot, {
        chatId: query.from.id,
        messageId: query.message.message_id,
        text: "❌ Free trial cancelled.",
      });
      return bot.answerCallbackQuery(query.id);
    }

    if (query.data === "admin:freetrial_close") {
      if (!isAdmin(query.from.id)) {
        return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
      }
      try {
        await bot.deleteMessage(query.message.chat.id, query.message.message_id);
      } catch (_) {
        await replaceMessage(bot, {
          chatId: query.message.chat.id,
          messageId: query.message.message_id,
          text: "↩️ Closed.",
        });
      }
      return bot.answerCallbackQuery(query.id);
    }

    if (query.data === "admin:freetrial_stop") {
      if (!isAdmin(query.from.id)) {
        return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
      }
      try {
        await stopFreeTrialManually(bot, query.message.chat.id, query);
      } catch (error) {
        logger.error("ADMIN_FREE_TRIAL", `Stop free trial error: ${error.message}`);
        bot.answerCallbackQuery(query.id, "Error", true);
      }
      return;
    }

    if (query.data !== "admin:freetrial") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const started = await sendFreeTrialPrompt(
      bot,
      query.from.id,
      query.from.id,
      query,
    );
    if (started) {
      return bot.answerCallbackQuery(query.id);
    }
  });

  bot.on("message", async (msg) => {
    if (!msg.text || msg.text.startsWith("/")) return;
    const telegramId = msg.from.id;

    if (keyboardTextsMatch(msg.text, "🎁 Free Trial") && isAdmin(telegramId)) {
      await sendFreeTrialPrompt(bot, msg.chat.id, telegramId);
      return;
    }

    const state = getState(telegramId);
    if (!state || !isAdmin(telegramId)) return;

    if (state.step === "WAITING_FREE_TRIAL_DURATION") {
      try {
        const durationStr = msg.text.trim().toLowerCase();
        const match = durationStr.match(/^(\d+)([mh])$/);

        if (!match) {
          bot.sendMessage(msg.chat.id, "❌ Invalid format. Use: 30m or 2h");
          return;
        }

        const amount = parseInt(match[1], 10);
        const unit = match[2];
        const totalMinutes = unit === "h" ? amount * 60 : amount;

        if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) {
          bot.sendMessage(msg.chat.id, "❌ Duration must be greater than 0.");
          return;
        }

        setState(telegramId, "WAITING_FREE_TRIAL_LINKS", { totalMinutes });
        bot.sendMessage(
          msg.chat.id,
          `🎁 Send free trial link limit per user\nFormat: positive number\n\n🔤 Example: ${getInputExample("free_trial_links")}`,
          cancelKeyboard("en", "admin:freetrial_cancel"),
        );
      } catch (error) {
        logger.error(
          "ADMIN_FREE_TRIAL",
          `Set free trial duration error: ${error.message}`,
        );
        bot.sendMessage(msg.chat.id, "❌ Error setting free trial");
        clearState(telegramId);
      }
      return;
    }

    if (state.step === "WAITING_FREE_TRIAL_LINKS") {
      try {
        const linkLimit = parseInt(String(msg.text).trim(), 10);
        if (!Number.isFinite(linkLimit) || linkLimit <= 0) {
          bot.sendMessage(
            msg.chat.id,
            "❌ Invalid link limit. Send a positive number (e.g. 200).",
          );
          return;
        }

        const totalMinutes = Number(state.data?.totalMinutes);
        if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) {
          bot.sendMessage(msg.chat.id, "❌ Session expired. Start free trial again.");
          clearState(telegramId);
          return;
        }

        await enableFreeTrial(
          bot,
          msg.chat.id,
          telegramId,
          totalMinutes,
          linkLimit,
        );
      } catch (error) {
        logger.error(
          "ADMIN_FREE_TRIAL",
          `Set free trial error: ${error.message}`,
        );
        bot.sendMessage(msg.chat.id, "❌ Error setting free trial");
        clearState(telegramId);
      }
    }
  });
}

module.exports = { register };
