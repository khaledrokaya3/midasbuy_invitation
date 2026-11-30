const { getDatabase } = require("../database/db");
const logger = require("./logger");

function isTelegramUnreachableError(error) {
  const status = Number(
    error?.response?.statusCode || error?.response?.body?.error_code || 0,
  );
  const desc = String(
    error?.response?.body?.description || error?.message || "",
  ).toLowerCase();

  if (status === 403) return true;
  if (
    desc.includes("bot was blocked") ||
    desc.includes("user is deactivated") ||
    desc.includes("bot was kicked") ||
    desc.includes("forbidden: bot")
  ) {
    return true;
  }

  if (status === 400 || desc.includes("etelegram: 400")) {
    if (
      desc.includes("chat not found") ||
      desc.includes("peer_id_invalid") ||
      desc.includes("user not found") ||
      desc.includes("chat_id is empty")
    ) {
      return true;
    }
  }

  return false;
}

async function markTelegramUnreachable(telegramId) {
  const id = String(telegramId || "").trim();
  if (!id) return;
  try {
    const db = getDatabase();
    await db.exec(
      "UPDATE users SET telegram_unreachable = 1 WHERE telegram_id = ? AND COALESCE(telegram_unreachable, 0) = 0",
      [id],
    );
    logger.warn("TELEGRAM", `Marked user ${id} as telegram_unreachable`);
  } catch (error) {
    logger.warn(
      "TELEGRAM",
      `Failed to mark unreachable ${id}: ${error.message}`,
    );
  }
}

async function clearTelegramUnreachable(telegramId) {
  const id = String(telegramId || "").trim();
  if (!id) return;
  try {
    const db = getDatabase();
    await db.exec(
      "UPDATE users SET telegram_unreachable = 0 WHERE telegram_id = ? AND COALESCE(telegram_unreachable, 0) <> 0",
      [id],
    );
  } catch (error) {
    logger.warn(
      "TELEGRAM",
      `Failed to clear unreachable ${id}: ${error.message}`,
    );
  }
}

async function handleDeliveryError(chatId, error, action) {
  if (isTelegramUnreachableError(error)) {
    await markTelegramUnreachable(chatId);
    logger.warn(
      "TELEGRAM",
      `${action} skipped for unreachable chat ${chatId}: ${error.message}`,
    );
    return true;
  }
  logger.warn(
    "TELEGRAM",
    `${action} failed for ${chatId}: ${error.message}`,
  );
  return false;
}

async function sendToUser(bot, chatId, text, options = {}) {
  if (!bot || !chatId) return false;
  try {
    await bot.sendMessage(chatId, text, options);
    return true;
  } catch (error) {
    await handleDeliveryError(chatId, error, "sendMessage");
    return false;
  }
}

async function sendPhotoToUser(bot, chatId, fileId, options = {}) {
  if (!bot || !chatId) return false;
  try {
    await bot.sendPhoto(chatId, fileId, options);
    return true;
  } catch (error) {
    await handleDeliveryError(chatId, error, "sendPhoto");
    return false;
  }
}

async function sendVideoToUser(bot, chatId, fileId, options = {}) {
  if (!bot || !chatId) return false;
  try {
    await bot.sendVideo(chatId, fileId, options);
    return true;
  } catch (error) {
    await handleDeliveryError(chatId, error, "sendVideo");
    return false;
  }
}

async function copyToUser(bot, chatId, fromChatId, messageId) {
  if (!bot || !chatId || !fromChatId || !messageId) return false;
  try {
    await bot.copyMessage(chatId, fromChatId, messageId);
    return true;
  } catch (error) {
    await handleDeliveryError(chatId, error, "copyMessage");
    return false;
  }
}

async function deliverToUser(bot, chatId, payload) {
  if (!bot || !chatId || !payload) return false;

  // Prefer exact copy (preserves custom emoji in text + photo/video captions).
  if (payload.fromChatId && payload.messageId) {
    return copyToUser(bot, chatId, payload.fromChatId, payload.messageId);
  }

  // Preserve admin formatting + premium/custom emoji entities as-is.
  // Do not force HTML parse_mode (it drops unknown custom emojis).
  // caption_entities must be JSON-stringified for sendPhoto/sendVideo (qs path).
  if (payload.type === "photo") {
    const options = { _skipCustomEmoji: true };
    if (payload.caption) options.caption = payload.caption;
    if (payload.caption_entities?.length) {
      options.caption_entities = payload.caption_entities;
    }
    return sendPhotoToUser(bot, chatId, payload.fileId, options);
  }
  if (payload.type === "video") {
    const options = { _skipCustomEmoji: true };
    if (payload.caption) options.caption = payload.caption;
    if (payload.caption_entities?.length) {
      options.caption_entities = payload.caption_entities;
    }
    return sendVideoToUser(bot, chatId, payload.fileId, options);
  }

  const options = { _skipCustomEmoji: true };
  if (payload.entities?.length) {
    options.entities = payload.entities;
  }
  return sendToUser(bot, chatId, payload.text, options);
}

async function getReachableApprovedUsers() {
  const db = getDatabase();
  return db.all(
    `SELECT telegram_id, language
     FROM users
     WHERE approved = 1 AND COALESCE(telegram_unreachable, 0) = 0`,
  );
}

module.exports = {
  isTelegramUnreachableError,
  markTelegramUnreachable,
  clearTelegramUnreachable,
  sendToUser,
  sendPhotoToUser,
  sendVideoToUser,
  copyToUser,
  deliverToUser,
  getReachableApprovedUsers,
};
