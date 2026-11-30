const userService = require("../../services/userService");
const {
  getState,
  setState,
  clearState,
  isAdmin,
} = require("../../bot/middleware");
const { cancelKeyboard } = require("../../utils/keyboards");
const { getInputExample } = require("../../utils/inputExamples");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const { deliverToUser } = require("../../utils/telegramDelivery");
const { keyboardTextsMatch } = require("../../utils/customEmoji");

function getBroadcastPayload(msg) {
  if (!msg?.message_id || !msg?.chat?.id) return null;

  // Keep source message refs so delivery can copyMessage exactly
  // (preserves custom emoji in text and media captions).
  const source = {
    fromChatId: msg.chat.id,
    messageId: msg.message_id,
  };

  if (msg.photo && msg.photo.length > 0) {
    const photo = msg.photo[msg.photo.length - 1];
    return {
      ...source,
      type: "photo",
      fileId: photo.file_id,
      caption: msg.caption || "",
      caption_entities: msg.caption_entities || [],
    };
  }

  if (msg.video) {
    return {
      ...source,
      type: "video",
      fileId: msg.video.file_id,
      caption: msg.caption || "",
      caption_entities: msg.caption_entities || [],
    };
  }

  if (msg.text && !msg.text.startsWith("/")) {
    return {
      ...source,
      type: "text",
      text: msg.text,
      entities: msg.entities || [],
    };
  }

  return null;
}

function register(bot) {
  bot.on("callback_query", async (query) => {
    if (query.data === "admin:broadcast_cancel") {
      clearState(query.from.id);
      await replaceMessage(bot, {
        chatId: query.from.id,
        messageId: query.message.message_id,
        text: "Broadcast cancelled.",
      });
      return bot.answerCallbackQuery(query.id);
    }

    if (query.data !== "admin:broadcast") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "Access denied", true);
    }

    setState(query.from.id, "WAITING_BROADCAST_MESSAGE");
    const promptMsg = `Send broadcast text, photo, or video.\n\nPhotos/videos may include a caption.\n\nExample: ${getInputExample("broadcast_message")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:broadcast_cancel"),
    );
  });

  bot.on("message", async (msg) => {
    const telegramId = msg.from.id;
    const state = getState(telegramId);

    if (
      state.step !== "WAITING_BROADCAST_MESSAGE" &&
      msg.text &&
      keyboardTextsMatch(msg.text, "📢 Broadcast") &&
      isAdmin(telegramId)
    ) {
      setState(telegramId, "WAITING_BROADCAST_MESSAGE");
      const promptMsg = `Send broadcast text, photo, or video.\n\nPhotos/videos may include a caption.\n\nExample: ${getInputExample("broadcast_message")}`;
      bot.sendMessage(
        msg.chat.id,
        promptMsg,
        cancelKeyboard("en", "admin:broadcast_cancel"),
      );
      return;
    }

    if (state.step !== "WAITING_BROADCAST_MESSAGE") return;

    try {
      const payload = getBroadcastPayload(msg);
      if (!payload) {
        bot.sendMessage(
          msg.chat.id,
          "Send text, photo, or video for the broadcast.",
          cancelKeyboard("en", "admin:broadcast_cancel"),
        );
        return;
      }

      const users = await userService.getAllUsers();

      let count = 0;
      for (const user of users) {
        if (user.approved !== 1) continue;
        if (Number(user.telegram_unreachable) === 1) continue;

        const sent = await deliverToUser(bot, user.telegram_id, payload);
        if (sent) count++;
      }

      bot.sendMessage(msg.chat.id, `Broadcast sent to ${count} users.`);
      clearState(telegramId);
    } catch (error) {
      logger.error("ADMIN_BROADCAST", `Broadcast error: ${error.message}`);
      bot.sendMessage(msg.chat.id, "Error sending broadcast");
      clearState(telegramId);
    }
  });
}

module.exports = { register };
