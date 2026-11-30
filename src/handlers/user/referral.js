const userService = require("../../services/userService");
const referralService = require("../../services/referralService");
const {
  getState,
  setState,
  clearState,
} = require("../../bot/middleware");
const { t, isRtlLang, applyRtlLayout, LRM } = require("../../utils/i18n");
const {
  cancelKeyboard,
  referralMenuKeyboard,
  referralPaginationKeyboard,
} = require("../../utils/keyboards");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const { isOperationInProgress } = require("../../utils/operationLock");
const { notifyAdmins } = require("../../utils/notifyAdmins");

function displayName(u) {
  if (!u) return "—";
  return u.full_name || (u.username ? `@${u.username}` : u.telegram_id || "—");
}

function adminUserLine(label, u) {
  const uname = u.username ? `@${u.username}` : "N/A";
  return (
    `${label}: <b>${displayName(u)}</b>\n` +
    `   username: ${uname}\n` +
    `   telegram_id: <code>${u.telegram_id}</code>\n` +
    `   db_id: <code>${u.id}</code>`
  );
}

async function handleReferralMenu(bot, chatId, telegramId, messageId = null) {
  try {
    const dash = await referralService.getReferralDashboard(telegramId);
    if (!dash) return;

    const lang = dash.user?.language || "en";
    const deepLink = await referralService.buildDeepLink(bot, dash.code);

    let participateWith;
    if (dash.partner) {
      participateWith = displayName(dash.partner);
    } else if (dash.pendingPartner) {
      participateWith = await t(telegramId, "referral.partner_pending", {
        name: displayName(dash.pendingPartner),
      });
    } else {
      participateWith = await t(telegramId, "referral.not_linked");
    }

    const text = await t(telegramId, "referral.menu", {
      code: dash.code,
      link: deepLink || "—",
      participateWith,
      points: String(Number(dash.points || 0).toFixed(2)),
      pointsToNext: String(Number(dash.pointsToNext || 0).toFixed(2)),
      newCount: String(dash.newCount),
      downlineCount: String(dash.downlineCount),
    });

    const options = {
      parse_mode: "HTML",
      ...referralMenuKeyboard(dash.canEnterCode, lang),
    };

    if (messageId) {
      await replaceMessage(bot, {
        chatId,
        messageId,
        text,
        options,
      });
    } else {
      await bot.sendMessage(chatId, text, options);
    }
  } catch (error) {
    logger.error("REFERRAL", `handleReferralMenu error: ${error.message}`);
  }
}

async function handleDownlineList(bot, chatId, telegramId, page, messageId) {
  const user = await userService.getUserById(telegramId);
  const lang = user?.language || "en";
  const data = await referralService.getDownlinePage(telegramId, page);
  let text = await t(telegramId, "referral.downline_header", {
    total: String(data.total),
    page: String(data.page),
    totalPages: String(data.totalPages),
  });
  text += "\n\n";

  if (!data.items.length) {
    text += await t(telegramId, "referral.downline_empty");
  } else {
    data.items.forEach((item, idx) => {
      const name = displayName(item);
      const code = item.referral_code || "—";
      let line = `${(data.page - 1) * referralService.REFERRALS_PER_PAGE + idx + 1}. ✨ ${name} — <code>${code}</code>`;
      // Keep <code> copy-clean; LRM only before the tag (outside copy entity)
      if (isRtlLang(lang)) {
        line = applyRtlLayout(line.replace(/<code\b/gi, `${LRM}<code`));
      }
      text += `${line}\n`;
    });
  }

  await replaceMessage(bot, {
    chatId,
    messageId,
    text,
    options: {
      parse_mode: "HTML",
      ...referralPaginationKeyboard("downline", data.page, data.totalPages, lang),
    },
  });
}

async function handleRewardsList(bot, chatId, telegramId, page, messageId) {
  const user = await userService.getUserById(telegramId);
  const lang = user?.language || "en";
  const data = await referralService.getRewardsPage(telegramId, page);
  let text = await t(telegramId, "referral.rewards_header", {
    total: String(data.total),
    page: String(data.page),
    totalPages: String(data.totalPages),
  });
  text += "\n\n";

  if (!data.items.length) {
    text += await t(telegramId, "referral.rewards_empty");
  } else {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      const typeLabel =
        item.reward_type === "new_users_milestone"
          ? await t(telegramId, "referral.reward_type_new_users")
          : await t(telegramId, "referral.reward_type_points");
      const date = item.created_at
        ? new Date(item.created_at).toISOString().slice(0, 10)
        : "—";
      text += `${(data.page - 1) * referralService.REWARDS_PER_PAGE + i + 1}. ${typeLabel} | +${item.links_awarded} 🔗 | ${date}\n`;
    }
  }

  await replaceMessage(bot, {
    chatId,
    messageId,
    text,
    options: {
      parse_mode: "HTML",
      ...referralPaginationKeyboard("rewards", data.page, data.totalPages, lang),
    },
  });
}

async function promptEnterCode(bot, chatId, telegramId) {
  const user = await userService.getUserById(telegramId);
  if (!user) return;
  if (user.partner_user_id) {
    const msg = await t(telegramId, "referral.error_already_partnered");
    return bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
  }
  setState(telegramId, "WAITING_REFERRAL_CODE");
  const prompt = await t(telegramId, "referral.enter_code_prompt");
  bot.sendMessage(chatId, prompt, {
    parse_mode: "HTML",
    ...cancelKeyboard(user.language || "en", "referral:cancel_input"),
  });
}

async function handleEnterCodeMessage(bot, msg) {
  const telegramId = String(msg.from.id);
  const state = getState(telegramId);
  if (state.step !== "WAITING_REFERRAL_CODE") return false;
  if (!msg.text || msg.text.startsWith("/")) return true;

  try {
    const code = msg.text.trim();
    const result = await referralService.enterPartnerCode(telegramId, code);
    clearState(telegramId);

    if (!result.ok) {
      if (result.error === "code_not_found") {
        logger.warn(
          "REFERRAL",
          `Partner code not found for ${telegramId}: raw=${JSON.stringify(msg.text)} normalized=${referralService.normalizeReferralCodeInput(msg.text)}`,
        );
      }
      const keyMap = {
        code_not_found: "referral.error_code_not_found",
        self: "referral.error_self",
        already_partnered: "referral.error_already_partnered",
        target_already_partnered: "referral.error_target_partnered",
        pending_elsewhere: "referral.error_pending_elsewhere",
        referrer_blocked: "referral.error_referrer_blocked",
        user_not_found: "referral.error_generic",
      };
      const msgKey = keyMap[result.error] || "referral.error_generic";
      const errMsg = await t(telegramId, msgKey);
      await bot.sendMessage(msg.chat.id, errMsg, { parse_mode: "HTML" });
      return true;
    }

    if (result.status === "completed") {
      const me = result.me;
      const partner = result.partner;

      const success = await t(telegramId, "referral.partner_complete", {
        name: displayName(partner),
        code: partner.referral_code,
      });
      await bot.sendMessage(msg.chat.id, success, { parse_mode: "HTML" });

      try {
        const partnerMsg = await t(
          partner.telegram_id,
          "referral.partner_complete",
          {
            name: displayName(me),
            code: me.referral_code,
          },
        );
        await bot.sendMessage(partner.telegram_id, partnerMsg, {
          parse_mode: "HTML",
        });
      } catch (error) {
        logger.warn(
          "REFERRAL",
          `Failed to notify partner ${partner.telegram_id}: ${error.message}`,
        );
      }

      try {
        const adminText =
          `🫶 <b>New partnership</b>\n\n` +
          `${adminUserLine("User 1", me)}\n\n` +
          `${adminUserLine("User 2", partner)}\n\n` +
          `🕦 ${new Date().toISOString()}`;
        await notifyAdmins(bot, adminText);
      } catch (error) {
        logger.warn(
          "REFERRAL",
          `Failed to notify admins of partnership: ${error.message}`,
        );
      }
    } else {
      const pending = await t(telegramId, "referral.partner_waiting", {
        name: displayName(result.partner),
        code: result.partner.referral_code,
      });
      await bot.sendMessage(msg.chat.id, pending, { parse_mode: "HTML" });
    }
    await handleReferralMenu(bot, msg.chat.id, telegramId);
  } catch (error) {
    if (isOperationInProgress(error)) {
      await bot.sendMessage(
        msg.chat.id,
        await t(telegramId, "referral.busy"),
        { parse_mode: "HTML" },
      );
      return true;
    }
    logger.error("REFERRAL", `enter code error: ${error.message}`);
    clearState(telegramId);
    await bot.sendMessage(
      msg.chat.id,
      await t(telegramId, "referral.error_generic"),
      { parse_mode: "HTML" },
    );
  }
  return true;
}

async function handleCallbackQuery(bot, query) {
  const chatId = query.message.chat.id;
  const telegramId = String(query.from.id);
  const data = query.data || "";
  const messageId = query.message.message_id;

  try {
    if (data === "user:referral" || data === "referral:menu") {
      await handleReferralMenu(bot, chatId, telegramId, messageId);
    } else if (data === "referral:enter_code") {
      await promptEnterCode(bot, chatId, telegramId);
    } else if (data === "referral:cancel_input") {
      clearState(telegramId);
      const cancelled = await t(telegramId, "input.cancelled");
      try {
        await bot.deleteMessage(chatId, messageId);
      } catch {
        await bot.sendMessage(chatId, cancelled, { parse_mode: "HTML" });
      }
    } else if (data.startsWith("referral:downline:")) {
      const page = parseInt(data.split(":")[2], 10) || 1;
      await handleDownlineList(bot, chatId, telegramId, page, messageId);
    } else if (data.startsWith("referral:rewards:")) {
      const page = parseInt(data.split(":")[2], 10) || 1;
      await handleRewardsList(bot, chatId, telegramId, page, messageId);
    }
    bot.answerCallbackQuery(query.id);
  } catch (error) {
    logger.error("REFERRAL", `callback error: ${error.message}`);
    bot.answerCallbackQuery(query.id, "Error", true);
  }
}

function register(bot) {
  bot.on("callback_query", (query) => {
    const data = query.data || "";
    if (
      data === "user:referral" ||
      data === "referral:menu" ||
      data === "referral:enter_code" ||
      data === "referral:cancel_input" ||
      data.startsWith("referral:downline:") ||
      data.startsWith("referral:rewards:")
    ) {
      handleCallbackQuery(bot, query);
    }
  });

  bot.on("message", async (msg) => {
    if (!msg.from) return;
    const state = getState(msg.from.id);
    if (state.step === "WAITING_REFERRAL_CODE") {
      await handleEnterCodeMessage(bot, msg);
    }
  });
}

module.exports = {
  register,
  handleReferralMenu,
  handleEnterCodeMessage,
};
