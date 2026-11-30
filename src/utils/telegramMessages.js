const logger = require("./logger");

const TELEGRAM_SEND_TIMEOUT_MS = Number(
  process.env.TELEGRAM_SEND_TIMEOUT_MS || 30000,
);

function withTimeout(promise, timeoutMs, label) {
  let timeoutId = null;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

async function sendMessage(bot, chatId, text, options = {}, timeoutMs) {
  return withTimeout(
    bot.sendMessage(chatId, text, options),
    timeoutMs || TELEGRAM_SEND_TIMEOUT_MS,
    "sendMessage",
  );
}

async function editMessage(bot, chatId, messageId, text, options = {}, timeoutMs) {
  if (!chatId || !messageId) {
    throw new Error("editMessage requires chatId and messageId");
  }

  return withTimeout(
    bot.editMessageText(text, {
      ...options,
      chat_id: chatId,
      message_id: messageId,
    }),
    timeoutMs || TELEGRAM_SEND_TIMEOUT_MS,
    "editMessageText",
  );
}

async function deleteMessageQuietly(bot, chatId, messageId) {
  if (!chatId || !messageId) return false;

  try {
    await withTimeout(
      bot.deleteMessage(chatId, messageId),
      TELEGRAM_SEND_TIMEOUT_MS,
      "deleteMessage",
    );
    return true;
  } catch (error) {
    logger.debug(
      "TELEGRAM",
      `deleteMessage ignored for ${chatId}/${messageId}: ${error.message}`,
    );
    return false;
  }
}

async function replaceMessage(
  bot,
  { chatId, messageId, text, options = {}, timeoutMs } = {},
) {
  if (chatId && messageId) {
    try {
      return await editMessage(
        bot,
        chatId,
        messageId,
        text,
        options,
        timeoutMs,
      );
    } catch (error) {
      if (
        String(error.message || "")
          .toLowerCase()
          .includes("message is not modified")
      ) {
        return null;
      }
      logger.debug(
        "TELEGRAM",
        `editMessageText failed for ${chatId}/${messageId}: ${error.message}`,
      );
      await deleteMessageQuietly(bot, chatId, messageId);
    }
  }

  return sendMessage(bot, chatId, text, options, timeoutMs);
}

function runInBackground(label, task) {
  Promise.resolve()
    .then(task)
    .catch((error) => {
      logger.warn("BACKGROUND", `${label} failed: ${error.message}`);
    });
}

module.exports = {
  TELEGRAM_SEND_TIMEOUT_MS,
  deleteMessageQuietly,
  editMessage,
  replaceMessage,
  runInBackground,
  sendMessage,
  withTimeout,
};
