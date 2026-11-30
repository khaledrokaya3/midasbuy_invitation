const userService = require("../../services/userService");
const linkFetchQueueService = require("../../services/linkFetchQueueService");
const linkQueueService = require("../../services/linkQueueService");
const browserPoolService = require("../../services/browserPoolService");
const { canUserUseFreeTrial } = require("../../utils/freeTrial");
const {
  getState,
  setState,
  clearState,
  isMaintenanceModeEnabled,
  isAdmin,
} = require("../../bot/middleware");
const { APPROVED, LinkFetchQueueStatuses } = require("../../utils/constants");
const { t, tSync } = require("../../utils/i18n");
const { cancelKeyboard } = require("../../utils/keyboards");
const logger = require("../../utils/logger");
const { enqueueUserLink } = require("./link");

const WAITING_PLAYER_ID = "WAITING_PLAYER_ID";
const PLAYER_ID_REGEX = /^\d{6,20}$/;

async function safeAnswerCallbackQuery(bot, queryId, text, showAlert = false) {
  try {
    await bot.answerCallbackQuery(queryId, text, showAlert);
  } catch (error) {
    logger.warn("FETCH", `answerCallbackQuery skipped: ${error.message}`);
  }
}

async function promptPlayerId(bot, chatId, telegramId) {
  const user = await userService.getUserById(telegramId);
  if (!user || user.approved !== APPROVED) return;
  const lang = user.language || "en";
  setState(telegramId, WAITING_PLAYER_ID);
  const msg = await t(telegramId, "fetch.enter_player_id");
  const cancelMarkup = cancelKeyboard(lang, "fetch:input_cancel");
  await bot.sendMessage(chatId, msg, {
    parse_mode: "HTML",
    reply_markup: cancelMarkup.reply_markup,
  });
}

async function handlePlayerIdInput(bot, msg) {
  const telegramId = String(msg.from.id);
  const state = getState(telegramId);
  if (!state || state.step !== WAITING_PLAYER_ID) return false;

  const chatId = msg.chat.id;
  const raw = String(msg.text || "").trim();

  if (!PLAYER_ID_REGEX.test(raw)) {
    const bad = await t(telegramId, "fetch.invalid_format");
    await bot.sendMessage(chatId, bad, { parse_mode: "HTML" });
    return true;
  }

  const user = await userService.getUserById(telegramId);
  if (!user || user.approved !== APPROVED) {
    clearState(telegramId);
    return true;
  }

  clearState(telegramId);

  const [trialEligible, allowance] = await Promise.all([
    canUserUseFreeTrial(user.id),
    linkQueueService.getUserQueueAllowance(user.id),
  ]);
  const remaining = allowance.remainingLinks;
  const hasInfinite = Boolean(allowance.infinite);

  if (remaining <= 0 && !trialEligible && !hasInfinite) {
    const noLinksMsg = await t(telegramId, "link.no_links_remaining");
    await bot.sendMessage(chatId, noLinksMsg, { parse_mode: "HTML" });
    return true;
  }

  const skipDecrement = trialEligible;
  const queueResult = await linkFetchQueueService.addPlayerIdToQueue(
    user.id,
    raw,
    { chatId, skipDecrement },
  );

  if (!queueResult.success || !queueResult.added) {
    const reason = queueResult.reason || "UNKNOWN";
    let errMsg;
    if (reason === "QUEUE_LIMIT_REACHED") {
      errMsg = await t(telegramId, "link.queue_limit_reached", {
        remainingLinks: String(queueResult.remainingLinks ?? remaining),
        queuedLinks: String(queueResult.queuedLinks ?? 0),
      });
    } else {
      errMsg = await t(telegramId, "fetch.queue_failed");
    }
    await bot.sendMessage(chatId, errMsg, { parse_mode: "HTML" });
    return true;
  }

  const [queuedMsg, cancelBtn] = await Promise.all([
    t(telegramId, "fetch.queued", {
      playerId: raw,
      position: String(queueResult.queuePosition || 1),
    }),
    t(telegramId, "fetch.cancel_btn"),
  ]);

  const sent = await bot.sendMessage(chatId, queuedMsg, {
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: String(cancelBtn),
            callback_data: `fetch:cancel:${queueResult.fetchId}`,
          },
        ],
      ],
    },
  });

  if (sent?.message_id) {
    await linkFetchQueueService.attachQueueMessage(
      queueResult.fetchId,
      chatId,
      sent.message_id,
    );
  }

  return true;
}

async function handleCancelFetch(bot, query) {
  const telegramId = String(query.from.id);
  const fetchId = parseInt(String(query.data).split(":")[2], 10);
  if (!fetchId) {
    await safeAnswerCallbackQuery(bot, query.id, "Invalid", true);
    return;
  }

  const user = await userService.getUserById(telegramId);
  if (!user) {
    await safeAnswerCallbackQuery(bot, query.id, "User not found", true);
    return;
  }

  const result = await linkFetchQueueService.cancelByUser(user.id, fetchId);
  if (!result.success) {
    const key =
      result.reason === "CURRENTLY_PROCESSING"
        ? "fetch.cancel_processing"
        : "fetch.cancel_failed";
    const msg = await t(telegramId, key);
    await safeAnswerCallbackQuery(bot, query.id, msg.replace(/<[^>]+>/g, ""), true);
    return;
  }

  const ok = await t(telegramId, "fetch.cancel_success");
  await safeAnswerCallbackQuery(bot, query.id, ok.replace(/<[^>]+>/g, ""));
  try {
    await bot.editMessageText(ok, {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      parse_mode: "HTML",
    });
  } catch (_) {
    await bot.sendMessage(query.message.chat.id, ok, { parse_mode: "HTML" });
  }
}

async function handleStartProcess(bot, query) {
  const telegramId = String(query.from.id);
  const fetchId = parseInt(String(query.data).split(":")[2], 10);
  if (!fetchId) {
    await safeAnswerCallbackQuery(bot, query.id, "Invalid", true);
    return;
  }

  const user = await userService.getUserById(telegramId);
  if (!user || user.approved !== APPROVED) {
    await safeAnswerCallbackQuery(bot, query.id, "Not allowed", true);
    return;
  }

  const row = await linkFetchQueueService.getById(fetchId);
  if (!row || Number(row.user_id) !== Number(user.id)) {
    await safeAnswerCallbackQuery(bot, query.id, "Not found", true);
    return;
  }

  if (row.status !== LinkFetchQueueStatuses.READY || !row.fetched_link_url) {
    const msg = await t(telegramId, "fetch.start_not_ready");
    await safeAnswerCallbackQuery(
      bot,
      query.id,
      msg.replace(/<[^>]+>/g, ""),
      true,
    );
    return;
  }

  if ((await isMaintenanceModeEnabled()) && !isAdmin(telegramId)) {
    await safeAnswerCallbackQuery(bot, query.id);
    const msg = await t(telegramId, "fetch.service_stopped");
    await bot.sendMessage(query.message.chat.id, msg, { parse_mode: "HTML" });
    return;
  }

  if (!browserPoolService.isRunning) {
    await safeAnswerCallbackQuery(bot, query.id);
    const msg = await t(telegramId, "fetch.service_stopped");
    await bot.sendMessage(query.message.chat.id, msg, { parse_mode: "HTML" });
    return;
  }

  await safeAnswerCallbackQuery(bot, query.id);

  const chatId = query.message.chat.id;
  const [trialEligible, allowance] = await Promise.all([
    canUserUseFreeTrial(user.id),
    linkQueueService.getUserQueueAllowance(user.id),
  ]);
  const skipDecrement =
    Number(row.skip_decrement) === 1 || trialEligible;

  const result = await enqueueUserLink(bot, {
    chatId,
    telegramId,
    user,
    linkUrl: String(row.fetched_link_url),
    skipDecrement,
    hasInfinite: Boolean(allowance.infinite),
    remaining: allowance.remainingLinks,
    messageId: query.message?.message_id || null,
    fetchedForPlayerId: row.player_id ? String(row.player_id) : null,
  });

  if (!result.ok) {
    const fail = await t(telegramId, "fetch.start_failed");
    await bot.sendMessage(chatId, fail, { parse_mode: "HTML" });
    return;
  }

  const linkId = result.queueResult?.linkId;
  await linkFetchQueueService.markStarted(fetchId, linkId);
}

function register(bot) {
  bot.on("message", async (msg) => {
    try {
      if (!msg.text || msg.text.startsWith("/")) return;
      const telegramId = String(msg.from.id);
      const state = getState(telegramId);
      if (state?.step === WAITING_PLAYER_ID) {
        await handlePlayerIdInput(bot, msg);
      }
    } catch (error) {
      logger.error("FETCH", `message handler error: ${error.message}`);
    }
  });

  bot.on("callback_query", async (query) => {
    try {
      const data = query.data || "";
      if (data === "fetch:input_cancel") {
        clearState(String(query.from.id));
        const msg = await t(query.from.id, "fetch.input_cancelled");
        await safeAnswerCallbackQuery(bot, query.id, msg.replace(/<[^>]+>/g, ""));
        try {
          await bot.deleteMessage(query.message.chat.id, query.message.message_id);
        } catch (_) {}
        return;
      }
      if (data.startsWith("fetch:cancel:")) {
        await handleCancelFetch(bot, query);
        return;
      }
      if (data.startsWith("fetch:start:")) {
        await handleStartProcess(bot, query);
      }
    } catch (error) {
      logger.error("FETCH", `callback error: ${error.message}`);
      await safeAnswerCallbackQuery(bot, query.id, "Error", true);
    }
  });
}

module.exports = {
  register,
  promptPlayerId,
  WAITING_PLAYER_ID,
  PLAYER_ID_REGEX,
};
