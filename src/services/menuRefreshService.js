const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");
const { APPROVED } = require("../utils/constants");
const { isAdmin } = require("../bot/middleware");
const {
  userReplyKeyboardFor,
  adminReplyKeyboardFor,
} = require("../utils/keyboards");

/** Chats that already received the current keyboard this process lifetime. */
const keyboardSynced = new Set();

function keyboardForUser(user) {
  const telegramId = String(user.telegram_id || "");
  return isAdmin(telegramId)
    ? adminReplyKeyboardFor(user)
    : userReplyKeyboardFor(user);
}

async function loadApprovedUser(telegramId) {
  const id = String(telegramId || "").trim();
  if (!id) return null;
  try {
    const db = getDatabase();
    return await db.one(
      `SELECT telegram_id, language, auto_uc_collect
       FROM users
       WHERE telegram_id = ?
         AND approved = ?
         AND (telegram_unreachable IS NULL OR telegram_unreachable = 0)`,
      [id, APPROVED],
    );
  } catch (_) {
    return null;
  }
}

/**
 * Silently attach the current reply keyboard to the next natural bot message.
 * Never overrides messages that already have inline_keyboard (e.g. Cancel).
 */
function installSilentKeyboardRefresh(bot) {
  if (!bot || bot._silentKeyboardRefreshInstalled) return;
  bot._silentKeyboardRefreshInstalled = true;

  const originalSendMessage = bot.sendMessage.bind(bot);

  bot.sendMessage = async function silentKeyboardSendMessage(
    chatId,
    text,
    options = {},
  ) {
    const id = String(chatId);
    let nextOptions = options;

    if (!keyboardSynced.has(id)) {
      const markup = options?.reply_markup;
      const alreadyHasKeyboard = Boolean(markup?.keyboard);
      const hasInline = Boolean(markup?.inline_keyboard?.length);
      const removesKeyboard = Boolean(markup?.remove_keyboard);

      if (alreadyHasKeyboard) {
        keyboardSynced.add(id);
      } else if (hasInline) {
        // Keep Cancel / action buttons — sync reply keyboard on a later message.
      } else if (!removesKeyboard) {
        const user = await loadApprovedUser(id);
        if (user) {
          nextOptions = {
            ...options,
            ...keyboardForUser(user),
          };
        }
        keyboardSynced.add(id);
      }
    }

    return originalSendMessage(chatId, text, nextOptions);
  };

  logger.info(
    "MENU_REFRESH",
    "Silent keyboard refresh armed (attaches on next natural reply)",
  );
}

function resetKeyboardSync() {
  keyboardSynced.clear();
}

module.exports = {
  installSilentKeyboardRefresh,
  resetKeyboardSync,
};
