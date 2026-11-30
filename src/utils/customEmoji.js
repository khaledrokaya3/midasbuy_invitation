const catalog = require("./customEmojis.json");

const INTERNAL_KEYS = new Set(["_skipCustomEmoji", "_customEmojiMap"]);

function uniqEntries(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    const key = `${entry.fallback}::${entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.sort((a, b) => b.fallback.length - a.fallback.length);
}

function entryFromValue(key, value) {
  if (value == null || key.startsWith("_")) return null;
  if (typeof value === "string") {
    const id = value.trim();
    return id ? { fallback: key, id } : null;
  }
  if (typeof value === "object") {
    const fallback = String(value.fallback || key);
    const id = String(value.id || "").trim();
    if (!fallback || !id) return null;
    return { fallback, id };
  }
  return null;
}

function fallbackAliases(fallback) {
  const value = String(fallback || "");
  if (!value) return [];
  const stripped = value.replace(/\uFE0F/g, "");
  const aliases = new Set([value]);
  if (stripped) aliases.add(stripped);
  if (stripped && stripped !== value) aliases.add(`${stripped}\uFE0F`);
  if (!value.includes("\uFE0F")) aliases.add(`${value}\uFE0F`);
  return [...aliases];
}

function expandEntriesWithAliases(entries) {
  const expanded = [];
  for (const entry of entries) {
    for (const fallback of fallbackAliases(entry.fallback)) {
      expanded.push({ fallback, id: entry.id });
    }
  }
  return uniqEntries(expanded);
}

function loadCatalogEntries() {
  const root = catalog && catalog.emojis ? catalog.emojis : catalog;
  const entries = [];
  for (const [key, value] of Object.entries(root || {})) {
    const entry = entryFromValue(key, value);
    if (entry) entries.push(entry);
  }
  return expandEntriesWithAliases(entries);
}

function overlayEntries(emojiMap) {
  if (!emojiMap) return [];
  if (typeof emojiMap !== "object") return [];
  const entries = [];
  for (const [key, value] of Object.entries(emojiMap)) {
    const entry = entryFromValue(key, value);
    if (entry) entries.push(entry);
  }
  return expandEntriesWithAliases(entries);
}

function getEntries(emojiMap) {
  return uniqEntries([...overlayEntries(emojiMap), ...loadCatalogEntries()]);
}

function utf16IndexOf(text, needle, fromIndex) {
  return String(text).indexOf(needle, fromIndex);
}

/**
 * Telegram MessageEntity offset/length are UTF-16 code units.
 * JS string indexOf/length already use UTF-16, so no extra conversion.
 */
function buildCustomEmojiEntities(text, emojiMap) {
  const source = String(text || "");
  const entities = [];
  const covered = new Uint8Array(source.length);
  for (const { fallback, id } of getEntries(emojiMap)) {
    let searchFrom = 0;
    while (searchFrom < source.length) {
      const index = utf16IndexOf(source, fallback, searchFrom);
      if (index === -1) break;
      const end = index + fallback.length;
      let overlaps = false;
      for (let i = index; i < end; i++) {
        if (covered[i]) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        entities.push({
          type: "custom_emoji",
          offset: index,
          length: fallback.length,
          custom_emoji_id: id,
        });
        for (let i = index; i < end; i++) covered[i] = 1;
      }
      searchFrom = end;
    }
  }
  return entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
}

function replaceFallbacksWithHtml(text, entries) {
  let result = "";
  let i = 0;
  const source = String(text || "");
  while (i < source.length) {
    let matched = null;
    for (const entry of entries) {
      if (source.startsWith(entry.fallback, i)) {
        matched = entry;
        break;
      }
    }
    if (matched) {
      result += `<tg-emoji emoji-id="${matched.id}">${matched.fallback}</tg-emoji>`;
      i += matched.fallback.length;
    } else {
      result += source[i];
      i += 1;
    }
  }
  return result;
}

function wrapHtmlCustomEmojis(html, emojiMap) {
  const entries = getEntries(emojiMap);
  if (!entries.length) return String(html || "");

  let inProtected = 0;
  return String(html || "").replace(/(<\/?[^>]+>)|([^<]+)/g, (full, tag, text) => {
    if (tag) {
      const lower = tag.toLowerCase();
      if (
        /^<tg-emoji\b/.test(lower) ||
        /^<code\b/.test(lower) ||
        /^<pre\b/.test(lower)
      ) {
        inProtected += 1;
      } else if (
        /^<\/tg-emoji\b/.test(lower) ||
        /^<\/code\b/.test(lower) ||
        /^<\/pre\b/.test(lower)
      ) {
        inProtected = Math.max(0, inProtected - 1);
      }
      return tag;
    }
    if (inProtected) return text;
    return replaceFallbacksWithHtml(text, entries);
  });
}

function wrapMarkdownV2CustomEmojis(text, emojiMap) {
  const entries = getEntries(emojiMap);
  if (!entries.length) return String(text || "");
  let result = "";
  let i = 0;
  const source = String(text || "");
  while (i < source.length) {
    let matched = null;
    for (const entry of entries) {
      if (source.startsWith(entry.fallback, i)) {
        matched = entry;
        break;
      }
    }
    if (matched) {
      result += `![${matched.fallback}](tg://emoji?id=${matched.id})`;
      i += matched.fallback.length;
    } else {
      result += source[i];
      i += 1;
    }
  }
  return result;
}

function parseModeOf(options) {
  return String(options?.parse_mode || options?.parseMode || "").toUpperCase();
}

function mergeEntities(existing, added) {
  const list = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(
    list.map((item) => `${item.type}:${item.offset}:${item.length}:${item.custom_emoji_id || ""}`),
  );
  for (const item of added) {
    const key = `${item.type}:${item.offset}:${item.length}:${item.custom_emoji_id || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(item);
  }
  return list;
}

function stripInternalOptions(options = {}) {
  const cleaned = { ...options };
  for (const key of INTERNAL_KEYS) delete cleaned[key];
  return cleaned;
}

function prepareOutgoingOptions(options = {}, emojiMap) {
  const map = emojiMap || options._customEmojiMap;
  const rest = stripInternalOptions(options);
  if (rest.reply_markup) {
    rest.reply_markup = applyIconsToReplyMarkup(rest.reply_markup, map);
  }
  return { rest, map };
}

function leadingCatalogMatch(text, emojiMap) {
  const source = String(text || "").replace(/^[ \u00A0]+/, "");
  if (!source) return null;
  for (const entry of getEntries(emojiMap)) {
    if (source.startsWith(entry.fallback)) return entry;
  }
  return null;
}

function stripLeadingEmojiGrapheme(text) {
  const source = String(text || "");
  if (!source) return source;
  let first = source[0];
  try {
    const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
    first = [...segmenter.segment(source)][0]?.segment || source[0];
  } catch {
    first = source[0];
  }
  if (!first || !/\p{Extended_Pictographic}/u.test(first)) return source;
  const rest = source.slice(first.length).replace(/^[ \u00A0]+/, "");
  return rest || source;
}

function normalizeButtonLabel(text) {
  let value = String(text || "").trim();
  if (!value) return value;
  while (true) {
    const match = leadingCatalogMatch(value);
    if (!match) break;
    const rest = value.slice(match.fallback.length).replace(/^[ \u00A0]+/, "");
    if (!rest || rest === value) break;
    value = rest;
  }
  const stripped = stripLeadingEmojiGrapheme(value);
  return stripped || value;
}

function keyboardTextsMatch(actual, expected) {
  if (actual === expected) return true;
  return normalizeButtonLabel(actual) === normalizeButtonLabel(expected);
}

function decorateKeyboardButton(button, emojiMap) {
  const original = typeof button === "string" ? { text: button } : button;
  if (!original || typeof original !== "object" || !original.text) return button;

  const next = { ...original };
  const match = leadingCatalogMatch(next.text, emojiMap);
  if (match) {
    const rest = next.text.slice(match.fallback.length).replace(/^[ \u00A0]+/, "");
    if (rest) next.text = rest;
    if (!next.icon_custom_emoji_id) next.icon_custom_emoji_id = match.id;
  }
  return next;
}

function mapKeyboardRows(rows, emojiMap) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) =>
    Array.isArray(row)
      ? row.map((button) => decorateKeyboardButton(button, emojiMap))
      : decorateKeyboardButton(row, emojiMap),
  );
}

function applyIconsToReplyMarkup(markup, emojiMap) {
  if (!markup || typeof markup !== "object") return markup;
  const hasWrapper = Boolean(markup.reply_markup);
  const inner = hasWrapper ? markup.reply_markup : markup;
  if (!inner || typeof inner !== "object") return markup;
  const next = { ...inner };
  if (next.keyboard) next.keyboard = mapKeyboardRows(next.keyboard, emojiMap);
  if (next.inline_keyboard) {
    next.inline_keyboard = mapKeyboardRows(next.inline_keyboard, emojiMap);
  }
  return hasWrapper ? { ...markup, reply_markup: next } : next;
}

function prepareOutgoingText(text, options = {}, emojiMap, { caption = false } = {}) {
  const source = text == null ? text : String(text);
  const { rest, map } = prepareOutgoingOptions(options, emojiMap);
  if (source == null || source === "") {
    return { text: source, options: rest };
  }

  const parseMode = parseModeOf(rest);
  if (parseMode === "HTML") {
    return { text: wrapHtmlCustomEmojis(source, map), options: rest };
  }
  if (parseMode === "MARKDOWNV2") {
    return { text: wrapMarkdownV2CustomEmojis(source, map), options: rest };
  }

  const added = buildCustomEmojiEntities(source, map);
  if (!added.length) return { text: source, options: rest };

  const entityKey = caption ? "caption_entities" : "entities";
  return {
    text: source,
    options: {
      ...rest,
      [entityKey]: mergeEntities(rest[entityKey], added),
    },
  };
}

function sendCustomEmojiMessage(bot, chatId, text, emojiMap = {}, options = {}) {
  const send = bot._rawSendMessage || bot.sendMessage.bind(bot);
  const prepared = prepareOutgoingText(text, options, emojiMap);
  return send(chatId, prepared.text, prepared.options);
}

function editCustomEmojiMessage(bot, chatId, messageId, text, emojiMap = {}, options = {}) {
  const edit = bot._rawEditMessageText || bot.editMessageText.bind(bot);
  const prepared = prepareOutgoingText(text, options, emojiMap);
  return edit(prepared.text, {
    ...prepared.options,
    chat_id: chatId,
    message_id: messageId,
  });
}

function installCustomEmoji(bot) {
  if (!bot || bot._customEmojiInstalled) return bot;

  bot._rawSendMessage = bot.sendMessage.bind(bot);
  bot._rawEditMessageText = bot.editMessageText.bind(bot);
  bot._rawSendPhoto = bot.sendPhoto.bind(bot);
  bot._rawSendVideo = bot.sendVideo.bind(bot);
  if (typeof bot.editMessageCaption === "function") {
    bot._rawEditMessageCaption = bot.editMessageCaption.bind(bot);
  }

  bot.sendMessage = function sendMessageWithCustomEmoji(chatId, text, options = {}) {
    if (options._skipCustomEmoji) {
      return bot._rawSendMessage(chatId, text, stripInternalOptions(options));
    }
    const prepared = prepareOutgoingText(text, options, options._customEmojiMap);
    return bot._rawSendMessage(chatId, prepared.text, prepared.options);
  };

  bot.editMessageText = function editMessageTextWithCustomEmoji(text, form = {}) {
    if (form._skipCustomEmoji) {
      return bot._rawEditMessageText(text, stripInternalOptions(form));
    }
    const prepared = prepareOutgoingText(text, form, form._customEmojiMap);
    return bot._rawEditMessageText(prepared.text, prepared.options);
  };

  if (typeof bot.sendDocument === "function") {
    bot._rawSendDocument = bot.sendDocument.bind(bot);
    bot.sendDocument = function sendDocumentWithCustomEmoji(
      chatId,
      doc,
      options = {},
      fileOptions,
    ) {
      if (options._skipCustomEmoji) {
        return bot._rawSendDocument(
          chatId,
          doc,
          stripInternalOptions(options),
          fileOptions,
        );
      }
      if (!options.caption && !options.reply_markup) {
        return bot._rawSendDocument(
          chatId,
          doc,
          stripInternalOptions(options),
          fileOptions,
        );
      }
      const prepared = prepareOutgoingText(
        options.caption || "",
        options,
        options._customEmojiMap,
        { caption: true },
      );
      return bot._rawSendDocument(
        chatId,
        doc,
        {
          ...prepared.options,
          ...(options.caption ? { caption: prepared.text } : {}),
        },
        fileOptions,
      );
    };
  }

  function ensureJsonEntities(options = {}) {
    const next = { ...options };
    if (next.entities && typeof next.entities !== "string") {
      next.entities = JSON.stringify(next.entities);
    }
    if (next.caption_entities && typeof next.caption_entities !== "string") {
      next.caption_entities = JSON.stringify(next.caption_entities);
    }
    return next;
  }

  bot.sendPhoto = function sendPhotoWithCustomEmoji(chatId, photo, options = {}) {
    if (options._skipCustomEmoji) {
      return bot._rawSendPhoto(
        chatId,
        photo,
        ensureJsonEntities(stripInternalOptions(options)),
      );
    }
    if (!options.caption && !options.reply_markup) {
      return bot._rawSendPhoto(chatId, photo, stripInternalOptions(options));
    }
    const prepared = prepareOutgoingText(
      options.caption || "",
      options,
      options._customEmojiMap,
      { caption: true },
    );
    return bot._rawSendPhoto(
      chatId,
      photo,
      ensureJsonEntities({
        ...prepared.options,
        ...(options.caption ? { caption: prepared.text } : {}),
      }),
    );
  };

  bot.sendVideo = function sendVideoWithCustomEmoji(chatId, video, options = {}) {
    if (options._skipCustomEmoji) {
      return bot._rawSendVideo(
        chatId,
        video,
        ensureJsonEntities(stripInternalOptions(options)),
      );
    }
    if (!options.caption && !options.reply_markup) {
      return bot._rawSendVideo(chatId, video, stripInternalOptions(options));
    }
    const prepared = prepareOutgoingText(
      options.caption || "",
      options,
      options._customEmojiMap,
      { caption: true },
    );
    return bot._rawSendVideo(
      chatId,
      video,
      ensureJsonEntities({
        ...prepared.options,
        ...(options.caption ? { caption: prepared.text } : {}),
      }),
    );
  };

  if (bot._rawEditMessageCaption) {
    bot.editMessageCaption = function editMessageCaptionWithCustomEmoji(caption, form = {}) {
      const prepared = prepareOutgoingText(caption, form, form._customEmojiMap, {
        caption: true,
      });
      return bot._rawEditMessageCaption(prepared.text, prepared.options);
    };
  }

  bot.sendCustomEmojiMessage = (chatId, text, emojiMap, options) =>
    sendCustomEmojiMessage(bot, chatId, text, emojiMap, options);
  bot.editCustomEmojiMessage = (chatId, messageId, text, emojiMap, options) =>
    editCustomEmojiMessage(bot, chatId, messageId, text, emojiMap, options);

  bot._customEmojiInstalled = true;
  return bot;
}

module.exports = {
  applyIconsToReplyMarkup,
  buildCustomEmojiEntities,
  sendCustomEmojiMessage,
  editCustomEmojiMessage,
  installCustomEmoji,
  keyboardTextsMatch,
  normalizeButtonLabel,
  prepareOutgoingText,
  wrapHtmlCustomEmojis,
};
