"use strict";

const { getDatabase } = require("../database/db");
const { creditDeposit } = require("./gearupIntegrationService");
const { notifyAdmins } = require("../utils/notifyAdmins");
const userService = require("../services/userService");
const { t } = require("../utils/i18n");
const logger = require("../utils/logger");
const { replaceMessage } = require("../utils/telegramMessages");

const POLL_INTERVAL_MS = 30_000;

let _isRunning = false;
let _intervalHandle = null;
let _bot = null;

function init(bot) {
  _bot = bot;
  logger.info("VodafoneMonitor", "Initialized (idle)");
}

function start() {
  if (_isRunning) {
    logger.info(
      "VodafoneMonitor",
      "Already running — skipping duplicate start",
    );
    return;
  }
  logger.info("VodafoneMonitor", "Starting polling every 30s");
  _isRunning = true;
  _intervalHandle = setInterval(_poll, POLL_INTERVAL_MS);
  _poll().catch((err) =>
    logger.error("VodafoneMonitor", "Poll error on start", err),
  );
}

function stop() {
  if (!_isRunning) return;
  clearInterval(_intervalHandle);
  _intervalHandle = null;
  _isRunning = false;
  logger.info("VodafoneMonitor", "Stopped — no pending Vodafone invoices");
}

function isRunning() {
  return _isRunning;
}

async function _poll() {
  try {
    const db = getDatabase();
    const pendingInvoices = await db.all(
      `SELECT d.*, u.telegram_id, u.language
       FROM deposits d
       JOIN users u ON u.id = d.user_id
       WHERE d.method = 'vodafone' AND d.status = 'pending'
       ORDER BY d.created_at ASC`,
      [],
    );

    if (!pendingInvoices || pendingInvoices.length === 0) {
      stop();
      return;
    }

    logger.info(
      "VodafoneMonitor",
      `Polling — ${pendingInvoices.length} pending invoice(s)`,
    );

    const now = new Date();

    for (const invoice of pendingInvoices) {
      if (invoice.expires_at && new Date(invoice.expires_at) <= now) {
        await _expireInvoice(invoice);
        continue;
      }

      const sms = await db.one(
        `SELECT TOP 1 * FROM vodafone_messages
         WHERE phone = ? AND amount = ? AND status = 'pending'
         AND created_at >= DATEADD(MINUTE, -5, CAST(? AS DATETIME2))
         ORDER BY created_at DESC`,
        [invoice.phone, parseFloat(invoice.egp_amount), invoice.created_at],
      );

      if (sms) {
        await _approveInvoice(invoice, sms);
      }
    }
  } catch (err) {
    logger.error("VodafoneMonitor", "Unhandled poll error", err);
  }
}

async function _approveInvoice(invoice, sms) {
  logger.info(
    "VodafoneMonitor",
    `Approving invoice #${invoice.id} for user ${invoice.telegram_id}`,
  );

  const db = getDatabase();

  const completed = await creditDeposit(invoice.id, {
    finalStatus: "confirmed",
    txId: `sms_${sms.id}`,
  });
  if (completed.skipped || completed.alreadyCompleted) return;
  await db.exec(
    `UPDATE vodafone_messages SET status = 'approved' WHERE id = ?`,
    [sms.id],
  );

  if (invoice.invoice_msg_id) {
    try {
      const tid = String(invoice.telegram_id);
      const confirmMsg = await t(tid, "deposit.success_egp", {
        amount: invoice.egp_amount,
      });
      await replaceMessage(_bot, {
        chatId: invoice.telegram_id,
        messageId: invoice.invoice_msg_id,
        text: confirmMsg,
        options: { parse_mode: "HTML" },
      });
    } catch (e) {
      logger.error(
        "VodafoneMonitor",
        "Could not replace invoice message",
        e.message,
      );
    }
  }

  const invoiceUser = await userService.getUserById(String(invoice.telegram_id));
  const adminText =
    `✅ <b>Vodafone Invoice CONFIRMED</b>\n\n` +
    `👤 User: @${invoiceUser?.username || invoice.telegram_id} (ID: <code>${invoice.telegram_id}</code>)\n` +
    `💰 Amount: <b>${invoice.egp_amount} EGP</b>\n` +
    `📱 Phone: <code>${invoice.phone}</code>\n` +
    `📋 Reference: ${sms.reference || "N/A"}\n` +
    `📥 SMS ID: ${sms.id}\n` +
    `🕦 Confirmed at: ${new Date().toISOString()}`;

  try {
    await notifyAdmins(_bot, adminText);
  } catch (e) {
    logger.error(
      "VodafoneMonitor",
      "Could not send admin notification",
      e.message,
    );
  }
}

async function _expireInvoice(invoice) {
  logger.info(
    "VodafoneMonitor",
    `Expiring invoice #${invoice.id} for user ${invoice.telegram_id}`,
  );

  const db = getDatabase();
  const expireResult = await db.exec(
    `UPDATE deposits SET status = 'expired' WHERE id = ? AND status = 'pending'`,
    [invoice.id],
  );
  if (!expireResult.changes) return;

  if (invoice.invoice_msg_id) {
    try {
      await _bot.deleteMessage(invoice.telegram_id, invoice.invoice_msg_id);
    } catch (e) {
      /* already deleted */
    }
    try {
      const tid = String(invoice.telegram_id);
      const expiredMsg = await t(tid, "deposit.invoice_expired_vodafone", {
        amount: invoice.egp_amount,
      });
      await _bot.sendMessage(invoice.telegram_id, expiredMsg, {
        parse_mode: "HTML",
      });
    } catch (e) {
      logger.error(
        "VodafoneMonitor",
        "Could not send expiry notice",
        e.message,
      );
    }
  }

  const invoiceUser = await userService.getUserById(String(invoice.telegram_id));
  const adminText =
    `⏱ <b>Vodafone Invoice EXPIRED</b>\n\n` +
    `👤 User: @${invoiceUser?.username || invoice.telegram_id} (ID: <code>${invoice.telegram_id}</code>)\n` +
    `💰 Amount: <b>${invoice.egp_amount} EGP</b>\n` +
    `📱 Phone: <code>${invoice.phone}</code>\n` +
    `🕦 Expired at: ${new Date().toISOString()}`;

  try {
    await notifyAdmins(_bot, adminText);
  } catch (e) {
    logger.error(
      "VodafoneMonitor",
      "Could not send admin notification",
      e.message,
    );
  }
}

module.exports = { init, start, stop, isRunning };
