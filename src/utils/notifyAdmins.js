const logger = require("./logger");
const userService = require("../services/userService");
const { APPROVED } = require("../utils/constants");
const { sendMessage } = require("./telegramMessages");

function parseAdminIds() {
  const raw = process.env.ADMIN_TELEGRAM_IDS;
  if (raw && raw.trim()) {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map((s) => parseInt(s, 10))
      .filter((n) => !isNaN(n));
  }
  const single = process.env.ADMIN_TELEGRAM_ID;
  if (single && single.trim()) {
    return single
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map((s) => parseInt(s, 10))
      .filter((n) => !isNaN(n));
  }
  return [];
}

async function ensureAdminsApproved() {
  const ids = parseAdminIds();
  if (ids.length === 0) {
    logger.warn("ADMIN_SETUP", "No admin IDs configured");
    return ids;
  }

  for (const adminId of ids) {
    const idStr = String(adminId);
    let user = await userService.getUserById(idStr);

    if (!user) {
      user = await userService.createUser(idStr, "admin", "Admin");
      logger.info("ADMIN_SETUP", `Created DB entry for admin ${adminId}`);
    }

    if (user.approved !== APPROVED) {
      await userService.approveUser(idStr);
      logger.info(
        "ADMIN_SETUP",
        `Auto-approved admin ${adminId} (was approved=${user.approved})`,
      );
    }
  }

  return ids;
}

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;
const SEND_DELAY_MS = 100;

async function sendMessageWithRetry(bot, id, message, sendOptions, retries = MAX_RETRIES) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const sent = await sendMessage(bot, id, message, sendOptions);
      return { status: "fulfilled", value: sent };
    } catch (err) {
      if (attempt < retries) {
        logger.warn(
          "NOTIFY_ADMINS",
          `Attempt ${attempt}/${retries} failed for admin ${id}: ${err.message}, retrying in ${RETRY_DELAY_MS}ms...`,
        );
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      } else {
        return { status: "rejected", reason: err, id };
      }
    }
  }
}

async function notifyAdmins(bot, message, options = {}) {
  const ids = parseAdminIds();
  if (ids.length === 0) {
    logger.warn("NOTIFY_ADMINS", "No admin IDs configured");
    return;
  }

  const sendOptions = { ...options };
  if (!sendOptions.parse_mode) {
    sendOptions.parse_mode = "HTML";
  }

  const results = [];
  for (const id of ids) {
    const result = await sendMessageWithRetry(bot, id, message, sendOptions);
    results.push(result);
    if (ids.length > 1) {
      await new Promise((r) => setTimeout(r, SEND_DELAY_MS));
    }
  }

  for (const r of results) {
    if (r.status === "rejected") {
      logger.error(
        "NOTIFY_ADMINS",
        `Failed to send to admin ${r.id} after ${MAX_RETRIES} attempts: ${r.reason}`,
      );
    }
  }

  return results;
}

module.exports = { notifyAdmins, parseAdminIds, ensureAdminsApproved };
