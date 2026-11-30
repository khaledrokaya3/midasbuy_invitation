"use strict";

const axios = require("axios");
const crypto = require("crypto");
const { getDatabase } = require("../database/db");
const userService = require("../services/userService");
const { creditDeposit } = require("./gearupIntegrationService");
const { notifyAdmins } = require("../utils/notifyAdmins");
const { t } = require("../utils/i18n");
const logger = require("../utils/logger");
const { replaceMessage } = require("../utils/telegramMessages");

const POLL_INTERVAL_MS = 30_000;

let _isRunning = false;
let _intervalHandle = null;
let _bot = null;

function init(bot) {
  _bot = bot;
  logger.info("BinanceMonitor", "Initialized (idle)");
}

function start() {
  if (_isRunning) {
    logger.info("BinanceMonitor", "Already running — skipping duplicate start");
    return;
  }
  logger.info("BinanceMonitor", "Starting polling every 30s");
  _isRunning = true;
  _intervalHandle = setInterval(_poll, POLL_INTERVAL_MS);
  _poll().catch((err) =>
    logger.error("BinanceMonitor", "Poll error on start", err),
  );
}

function stop() {
  if (!_isRunning) return;
  clearInterval(_intervalHandle);
  _intervalHandle = null;
  _isRunning = false;
  logger.info("BinanceMonitor", "Stopped — no pending Binance invoices");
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
       WHERE d.method = 'binance_internal' AND d.status = 'pending'
       ORDER BY d.created_at ASC`,
      [],
    );

    if (!pendingInvoices || pendingInvoices.length === 0) {
      stop();
      return;
    }

    logger.info(
      "BinanceMonitor",
      `Polling — ${pendingInvoices.length} pending invoice(s)`,
    );

    const transactions = await _fetchTransactions(pendingInvoices);
    const now = new Date();

    for (const invoice of pendingInvoices) {
      if (invoice.expires_at && new Date(invoice.expires_at) <= now) {
        await _expireInvoice(invoice);
        continue;
      }

      if (transactions) {
        const match = _matchTransaction(invoice, transactions);
        if (match) {
          await _approveInvoice(invoice, match);
        }
      }
    }
  } catch (err) {
    logger.error("BinanceMonitor", "Unhandled poll error", err);
  }
}

async function _fetchTransactions(pendingInvoices) {
  try {
    const db = getDatabase();
    const apiKeyRow = await db.one(
      "SELECT value FROM settings WHERE [key] = 'binance_api_key'",
    );
    const apiKey = apiKeyRow?.value ?? null;
    const apiSecretRow = await db.one(
      "SELECT value FROM settings WHERE [key] = 'binance_api_secret'",
    );
    const apiSecret = apiSecretRow?.value ?? null;
    if (
      !apiKey ||
      !apiSecret ||
      apiKey === "not_set" ||
      apiSecret === "not_set"
    ) {
      logger.error("BinanceMonitor", "Binance API credentials not configured");
      return null;
    }

    const earliestCreatedAt = pendingInvoices.reduce((min, inv) => {
      const t = new Date(inv.created_at).getTime();
      return t < min ? t : min;
    }, Date.now());
    const startTime = Math.max(0, earliestCreatedAt - 30 * 60 * 1000);

    const params = {
      timestamp: Date.now(),
      recvWindow: 60000,
      startTime,
    };

    const queryString = new URLSearchParams(params).toString();
    const signature = crypto
      .createHmac("sha256", apiSecret)
      .update(queryString)
      .digest("hex");

    params.signature = signature;

    const response = await axios.get(
      "https://api.binance.com/sapi/v1/pay/transactions",
      {
        params,
        headers: {
          "X-MBX-APIKEY": apiKey,
        },
        timeout: 10_000,
      },
    );

    return response.data?.data ?? [];
  } catch (err) {
    logger.error("BinanceMonitor", "Binance API error", err.message);
    return null;
  }
}

function _matchTransaction(invoice, transactions) {
  const expectedMemo = (invoice.memo ?? "").trim().toUpperCase();
  const expectedAmount = parseFloat(invoice.amount);

  return (
    transactions.find((tx) => {
      const txAmount = parseFloat(tx.amount ?? 0);
      const txMemo = (tx.note ?? "").trim().toUpperCase();
      return (
        tx.currency === "USDT" &&
        txAmount > 0 &&
        txAmount === expectedAmount &&
        txMemo === expectedMemo
      );
    }) ?? null
  );
}

async function _approveInvoice(invoice, txData) {
  logger.info(
    "BinanceMonitor",
    `Approving invoice #${invoice.id} for user ${invoice.telegram_id}`,
  );

  const db = getDatabase();
  const completed = await creditDeposit(invoice.id, {
    finalStatus: "confirmed",
    txId: txData.transactionId ?? txData.orderId ?? "binance_auto",
  });
  if (completed.skipped || completed.alreadyCompleted) return;

  if (invoice.invoice_msg_id) {
    try {
      const tid = String(invoice.telegram_id);
      const confirmMsg = await t(tid, "deposit.success", {
        amount: invoice.amount,
      });
      await replaceMessage(_bot, {
        chatId: invoice.telegram_id,
        messageId: invoice.invoice_msg_id,
        text: confirmMsg,
        options: { parse_mode: "HTML" },
      });
    } catch (e) {
      logger.error(
        "BinanceMonitor",
        "Could not replace invoice message",
        e.message,
      );
    }
  }

  const invoiceUser = await userService.getUserById(
    String(invoice.telegram_id),
  );
  const adminText =
    `✅ <b>Binance Invoice CONFIRMED</b>\n\n` +
    `👤 User: @${invoiceUser?.username || invoice.telegram_id} (ID: <code>${invoice.telegram_id}</code>)\n` +
    `💰 Amount: <b>$${invoice.amount} USDT</b>\n` +
    `📎 Memo: <code>${invoice.memo}</code>\n` +
    `🆔 TX: <code>${txData.transactionId ?? "auto-matched"}</code>\n` +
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
    "BinanceMonitor",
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
      /* Message may already be deleted */
    }
    try {
      const tid = String(invoice.telegram_id);
      const expiredMsg = await t(tid, "deposit.invoice_expired_binance", {
        amount: invoice.amount,
      });
      await _bot.sendMessage(invoice.telegram_id, expiredMsg, {
        parse_mode: "HTML",
      });
    } catch (e) {
      logger.error("BinanceMonitor", "Could not send expiry notice", e.message);
    }
  }

  const invoiceUser = await userService.getUserById(
    String(invoice.telegram_id),
  );
  const adminText =
    `⏱ <b>Binance Invoice EXPIRED</b>\n\n` +
    `👤 User: @${invoiceUser?.username || invoice.telegram_id} (ID: <code>${invoice.telegram_id}</code>)\n` +
    `💰 Amount: <b>$${invoice.amount} USDT</b>\n` +
    `📎 Memo: <code>${invoice.memo}</code>\n` +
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
