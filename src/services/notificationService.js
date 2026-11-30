const { t } = require("../utils/i18n");
const logger = require("../utils/logger");

let _bot = null;

function init(bot) {
  _bot = bot;
}

async function notifyBalanceChange(
  telegramId,
  amount,
  newBalance,
  currency,
  adminNote,
) {
  try {
    if (!_bot) return;

    const tid = String(telegramId);
    const changeType =
      amount > 0
        ? await t(tid, "admin.balance_increase")
        : await t(tid, "admin.balance_decrease");
    const noteText = adminNote
      ? "\n\n" + (await t(tid, "admin.balance_note_prefix")) + adminNote
      : "";

    const currencyLabel = currency === "egp" ? "EGP" : "USDT";
    const amountDisplay =
      currency === "egp"
        ? `${Math.abs(amount).toFixed(2)} EGP`
        : `${Math.abs(amount).toFixed(2)} USDT`;
    let msg;
    currency === "egp"
      ? (msg = await t(tid, "admin.balance_adjusted_egp", {
          change_type: changeType,
          amount: amountDisplay,
          balance: newBalance.toFixed(2),
          note: noteText,
        }))
      : (msg = await t(tid, "admin.balance_adjusted", {
          change_type: changeType,
          amount: amountDisplay,
          balance: newBalance.toFixed(2),
          note: noteText,
        }));

    await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
  } catch (err) {
    logger.error(
      "NOTIFICATION",
      `notifyBalanceChange error for ${telegramId}: ${err.message}`,
    );
  }
}

async function notifyDepositConfirmed(telegramId, amount, currency) {
  try {
    if (!_bot) return;
    const tid = String(telegramId);
    const currencyLabel = currency === "egp" ? "EGP" : "USDT";
    const msg = await t(tid, "deposit.admin_confirmed", {
      amount: amount.toFixed(2),
      currency: currencyLabel,
    });
    await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
  } catch (err) {
    logger.error(
      "NOTIFICATION",
      `notifyDepositConfirmed error: ${err.message}`,
    );
  }
}

async function notifyDepositRejected(telegramId) {
  try {
    if (!_bot) return;
    const tid = String(telegramId);
    const msg = await t(tid, "deposit.admin_rejected");
    await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
  } catch (err) {
    logger.error("NOTIFICATION", `notifyDepositRejected error: ${err.message}`);
  }
}

async function notifyUserApproved(telegramId) {
  try {
    if (!_bot) return;
    const tid = String(telegramId);
    const msg = await t(tid, "user.approved");
    await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
  } catch (err) {
    logger.error("NOTIFICATION", `notifyUserApproved error: ${err.message}`);
  }
}

async function notifyUserBlocked(telegramId) {
  try {
    if (!_bot) return;
    const tid = String(telegramId);
    const msg = await t(tid, "user.blocked");
    await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
  } catch (err) {
    logger.error("NOTIFICATION", `notifyUserBlocked error: ${err.message}`);
  }
}

async function notifyFreeLinksAdded(telegramId, amount, newTotal) {
  try {
    if (!_bot) return;
    const tid = String(telegramId);
    const msg = await t(tid, "stats.free_links_added", {
      amount: String(amount),
      newTotal: String(newTotal),
    });
    await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
  } catch (err) {
    logger.error("NOTIFICATION", `notifyFreeLinksAdded error: ${err.message}`);
  }
}

async function notifyLinkProcessed(telegramId, visits, success, error) {
  try {
    if (!_bot) return;
    const tid = String(telegramId);
    if (success) {
      const msg = await t(tid, "link.visit_success", {
        visits: String(visits),
      });
      await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
    } else {
      const msg = await t(tid, "link.visit_failed", {
        error: error || "Unknown error",
      });
      await _bot.sendMessage(tid, msg, { parse_mode: "HTML" });
    }
  } catch (err) {
    logger.error("NOTIFICATION", `notifyLinkProcessed error: ${err.message}`);
  }
}

module.exports = {
  init,
  notifyBalanceChange,
  notifyDepositConfirmed,
  notifyDepositRejected,
  notifyUserApproved,
  notifyUserBlocked,
  notifyFreeLinksAdded,
  notifyLinkProcessed,
};
