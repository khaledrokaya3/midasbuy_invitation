const userService = require("../services/userService");
const { PENDING, APPROVED, BLOCKED } = require("../utils/constants");
const { parseAdminIds } = require("../utils/notifyAdmins");
const settingsService = require("../services/settingsService");
const { t } = require("../utils/i18n");
const logger = require("../utils/logger");
const rateLimitService = require("../services/rateLimitService");

const conversationState = new Map();
const recentCallbacks = new Map();
const recentMessages = new Map();
const CALLBACK_DEDUPE_MS = 1200;
const MESSAGE_DEDUPE_MS = 2000;
const CALLBACK_AUTO_ACK_MS = Number(process.env.CALLBACK_AUTO_ACK_MS || 800);
const CALLBACK_ACK_TTL_MS = 60 * 1000;
const GUARD_DB_TIMEOUT_MS = Number(process.env.GUARD_DB_TIMEOUT_MS || 250);
const MAINTENANCE_COLD_TIMEOUT_MS = Number(
  process.env.GUARD_MAINTENANCE_COLD_TIMEOUT_MS || 2000,
);
const USER_GUARD_CACHE_TTL_MS = Number(
  process.env.USER_GUARD_CACHE_TTL_MS || 10 * 1000,
);
const MAINTENANCE_CACHE_TTL_MS = Number(
  process.env.MAINTENANCE_CACHE_TTL_MS || 5 * 1000,
);
const userGuardCache = new Map();
let maintenanceGuardCache = {
  value: false,
  expiresAt: 0,
  refreshPromise: null,
};

function getState(telegramId) {
  return conversationState.get(String(telegramId)) || { step: null, data: {} };
}

function setState(telegramId, step, data = {}) {
  conversationState.set(String(telegramId), { step, data });
}

function clearState(telegramId) {
  conversationState.delete(String(telegramId));
}

function isAdmin(telegramId) {
  const ids = parseAdminIds();
  if (!ids.length) return false;
  const asNumber = Number(telegramId);
  if (Number.isFinite(asNumber) && ids.includes(asNumber)) return true;
  const asString = String(telegramId ?? "").trim();
  return ids.some((id) => String(id) === asString);
}

// Changes: Added 'admin:cancel_deposit:' to ADMIN_CALLBACK_PREFIXES so the
// hard block guard allows admin cancel deposit callbacks to reach the handler.

const ADMIN_CALLBACK_PREFIXES = [
  "admin:",
  "users:",
  "accounts:",
  "settings:",
  "app:",
  "deposit:admin_confirm:",
  "deposit:admin_reject:",
  "admin:cancel_deposit:",
  "admin:cancel_input",
  "stats_admin:",
  "pkg_edit:",
  "gearup:admin",
];
const ADMIN_BACK_CALLBACKS = [
  "back:main",
  "back:users",
  "back:accounts",
  "back:settings",
  "back:payment_settings",
  "back:stats_admin",
];

function isAdminCallback(data) {
  if (!data) return false;
  return (
    ADMIN_CALLBACK_PREFIXES.some((prefix) => data.startsWith(prefix)) ||
    ADMIN_BACK_CALLBACKS.includes(data)
  );
}

function shouldDropDuplicateCallback(fromId, data) {
  if (!fromId || !data) return false;

  const now = Date.now();
  const key = `${fromId}:${data}`;
  const lastSeen = recentCallbacks.get(key) || 0;

  for (const [storedKey, seenAt] of recentCallbacks) {
    if (now - seenAt > CALLBACK_DEDUPE_MS * 4) {
      recentCallbacks.delete(storedKey);
    }
  }

  if (now - lastSeen < CALLBACK_DEDUPE_MS) {
    return true;
  }

  recentCallbacks.set(key, now);
  return false;
}

function shouldDropDuplicateMessage(fromId, text) {
  if (!fromId || !text) return false;

  const normalized = String(text).trim();
  if (!normalized) return false;

  const now = Date.now();
  const key = `${fromId}:${normalized}`;
  const lastSeen = recentMessages.get(key) || 0;

  for (const [storedKey, seenAt] of recentMessages) {
    if (now - seenAt > MESSAGE_DEDUPE_MS * 4) {
      recentMessages.delete(storedKey);
    }
  }

  if (now - lastSeen < MESSAGE_DEDUPE_MS) {
    return true;
  }

  recentMessages.set(key, now);
  return false;
}

async function isMaintenanceModeEnabled() {
  const value = await settingsService.getSetting("maintina");
  return ["1", "true", "yes", "on"].includes(
    String(value || "").trim().toLowerCase(),
  );
}

function invalidateMaintenanceGuardCache() {
  maintenanceGuardCache = {
    value: false,
    expiresAt: 0,
    refreshPromise: null,
  };
}

function withTimeout(promise, timeoutMs, fallbackValue) {
  let timeoutId = null;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(fallbackValue), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

function isTransientDbError(error) {
  const message = String(error?.message || "").toLowerCase();
  const causeMessage = String(error?.cause?.message || "").toLowerCase();
  const code = String(error?.code || error?.cause?.code || "").toLowerCase();
  const text = `${message} ${causeMessage} ${code}`;

  return (
    text.includes("fetch failed") ||
    text.includes("network") ||
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("socket") ||
    text.includes("econnreset") ||
    text.includes("econnrefused") ||
    text.includes("etimedout") ||
    text.includes("enotfound") ||
    text.includes("eai_again") ||
    text.includes("tls")
  );
}

async function loadUserForGuard(fromId) {
  try {
    const user = await userService.getUserById(fromId);
    userGuardCache.set(String(fromId), {
      user,
      expiresAt: Date.now() + USER_GUARD_CACHE_TTL_MS,
      refreshPromise: null,
    });
    return user;
  } catch (error) {
    if (isTransientDbError(error)) {
      logger.warn(
        "MIDDLEWARE",
        `User lookup failed open for ${fromId}: ${error.message}`,
      );
      return null;
    }
    throw error;
  }
}

function refreshUserForGuard(fromId) {
  const key = String(fromId);
  const cached = userGuardCache.get(key);
  if (cached?.refreshPromise) return cached.refreshPromise;

  const refreshPromise = loadUserForGuard(key)
    .catch((error) => {
      logger.error(
        "MIDDLEWARE",
        `User guard refresh failed for ${key}: ${error.message}`,
      );
      return cached?.user || null;
    })
    .finally(() => {
      const latest = userGuardCache.get(key);
      if (latest?.refreshPromise === refreshPromise) {
        latest.refreshPromise = null;
      }
    });

  userGuardCache.set(key, {
    user: cached?.user || null,
    expiresAt: cached?.expiresAt || 0,
    refreshPromise,
  });
  return refreshPromise;
}

async function getUserForGuard(fromId) {
  const key = String(fromId);
  const cached = userGuardCache.get(key);
  const now = Date.now();

  if (cached && cached.expiresAt > now) return cached.user;

  const refreshPromise = refreshUserForGuard(key);
  if (cached) return cached.user;

  return withTimeout(refreshPromise, GUARD_DB_TIMEOUT_MS, null);
}

async function loadMaintenanceModeForGuard(fromId) {
  try {
    const enabled = await isMaintenanceModeEnabled();
    maintenanceGuardCache = {
      value: enabled,
      expiresAt: Date.now() + MAINTENANCE_CACHE_TTL_MS,
      refreshPromise: null,
    };
    return enabled;
  } catch (error) {
    if (isTransientDbError(error)) {
      const hasKnownValue = maintenanceGuardCache.expiresAt > 0;
      const fallback = hasKnownValue
        ? Boolean(maintenanceGuardCache.value)
        : false;
      logger.warn(
        "MIDDLEWARE",
        `Maintenance lookup failed for ${fromId}: ${error.message} - using ${fallback ? "CLOSED" : "OPEN"}`,
      );
      return fallback;
    }
    throw error;
  }
}

function refreshMaintenanceModeForGuard(fromId) {
  if (maintenanceGuardCache.refreshPromise) {
    return maintenanceGuardCache.refreshPromise;
  }

  const refreshPromise = loadMaintenanceModeForGuard(fromId)
    .catch((error) => {
      logger.error(
        "MIDDLEWARE",
        `Maintenance guard refresh failed for ${fromId}: ${error.message}`,
      );
      if (maintenanceGuardCache.expiresAt > 0) {
        return Boolean(maintenanceGuardCache.value);
      }
      return false;
    })
    .finally(() => {
      if (maintenanceGuardCache.refreshPromise === refreshPromise) {
        maintenanceGuardCache.refreshPromise = null;
      }
    });

  maintenanceGuardCache = {
    ...maintenanceGuardCache,
    refreshPromise,
  };
  return refreshPromise;
}

async function isMaintenanceModeEnabledForGuard(fromId) {
  const now = Date.now();
  if (maintenanceGuardCache.expiresAt > now) {
    return maintenanceGuardCache.value;
  }

  const refreshPromise = refreshMaintenanceModeForGuard(fromId);
  if (maintenanceGuardCache.expiresAt > 0) {
    return Boolean(maintenanceGuardCache.value);
  }

  const result = await withTimeout(
    refreshPromise,
    MAINTENANCE_COLD_TIMEOUT_MS,
    null,
  );
  if (result === null) {
    logger.warn(
      "MIDDLEWARE",
      `Maintenance guard timeout for ${fromId} - failing open`,
    );
    return false;
  }
  return Boolean(result);
}

async function primeMaintenanceGuard() {
  try {
    const enabled = await loadMaintenanceModeForGuard("startup");
    logger.info(
      "MIDDLEWARE",
      `Maintenance guard primed (enabled=${Boolean(enabled)})`,
    );
    return Boolean(enabled);
  } catch (error) {
    logger.warn(
      "MIDDLEWARE",
      `Maintenance guard prime failed: ${error.message} - failing open until next lookup`,
    );
    return false;
  }
}

async function buildMaintenanceReply(fromId) {
  const [maintenanceMsg, contactBtnText, alertText] = await Promise.all([
    t(fromId, "maintenance.active"),
    t(fromId, "btn_message_admin"),
    t(fromId, "maintenance.alert"),
  ]);
  return {
    text: maintenanceMsg,
    alertText,
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: contactBtnText,
            url: "https://t.me/Gamers_pay",
          },
        ],
      ],
    },
  };
}

// Fallback text is multilingual and stored in locale JSON (UTF-8 safe)
const _enLocale = require("../locales/en.json");
const MAINTENANCE_FALLBACK_TEXT =
  _enLocale["maintenance.active"] ||
  "The bot is under maintenance. Contact @Gamers_pay";
const MAINTENANCE_FALLBACK_ALERT =
  _enLocale["maintenance.alert"] || "Maintenance";

function getUpdateChatId(update, isCallback) {
  if (update.message?.chat?.id) return update.message.chat.id;
  if (update.edited_message?.chat?.id) return update.edited_message.chat.id;
  if (isCallback && update.callback_query?.message?.chat?.id) {
    return update.callback_query.message.chat.id;
  }
  return null;
}

/**
 * Player-ID fetch queue stays available during maintenance.
 * Start process still runs through fetch handlers (service_stopped / pool check).
 */
function isLinkFetchUpdateDuringMaintenance(update, fromId, isCallback) {
  if (isCallback) {
    const data = String(update.callback_query?.data || "");
    return data.startsWith("fetch:");
  }

  const state = getState(fromId);
  if (state?.step === "WAITING_PLAYER_ID") return true;

  const text = update.message?.text;
  if (!text) return false;
  try {
    const { keyboardTextsMatch } = require("../utils/customEmoji");
    const { tSync } = require("../utils/i18n");
    for (const lang of ["en", "ar", "ur"]) {
      if (keyboardTextsMatch(text, tSync(lang, "btn_player_id"))) return true;
    }
  } catch (_) {}
  return false;
}

// Task 2: Hard block guard � wraps bot.processUpdate to intercept ALL updates
// before any handler fires. node-telegram-bot-api uses EventEmitter, so
// bot.on() listeners cannot prevent other listeners from executing. Wrapping
// processUpdate is the only reliable way to enforce a true hard block.
//
// Blocked users (approved === BLOCKED) are silently rejected:
//   - callback_query: answered with no text (dismisses loading spinner)
//   - messages: dropped entirely (no reply sent)
//   - conversation state is cleared for blocked users
//
// Admin users are exempt � they cannot be blocked.
// If user row is null (new user, no /start yet), the update passes through.
// Admin callback access control is also enforced here.
function isOldCallbackQueryError(error) {
  const message = String(error?.message || "").toLowerCase();
  return (
    message.includes("query is too old") ||
    message.includes("query id is invalid") ||
    message.includes("response timeout expired")
  );
}

function installCallbackAckGuard(bot) {
  if (bot._callbackAckGuardInstalled) return;

  const originalAnswerCallbackQuery = bot.answerCallbackQuery.bind(bot);
  const answeredCallbackIds = new Map();

  function cleanupAnsweredCallbacks() {
    const now = Date.now();
    for (const [queryId, seenAt] of answeredCallbackIds) {
      if (now - seenAt > CALLBACK_ACK_TTL_MS) {
        answeredCallbackIds.delete(queryId);
      }
    }
  }

  bot.answerCallbackQuery = async function guardedAnswerCallbackQuery(
    queryId,
    ...args
  ) {
    cleanupAnsweredCallbacks();
    if (answeredCallbackIds.has(queryId)) return false;

    try {
      const result = await originalAnswerCallbackQuery(queryId, ...args);
      answeredCallbackIds.set(queryId, Date.now());
      return result;
    } catch (error) {
      if (isOldCallbackQueryError(error)) {
        answeredCallbackIds.set(queryId, Date.now());
        logger.debug(
          "MIDDLEWARE",
          `Callback ACK ignored for expired query ${queryId}: ${error.message}`,
        );
        return false;
      }
      throw error;
    }
  };

  bot._scheduleCallbackAutoAck = function scheduleCallbackAutoAck(queryId) {
    cleanupAnsweredCallbacks();
    if (answeredCallbackIds.has(queryId)) return;

    setTimeout(() => {
      if (answeredCallbackIds.has(queryId)) return;
      bot.answerCallbackQuery(queryId).catch((error) => {
        logger.debug(
          "MIDDLEWARE",
          `Auto callback ACK failed for ${queryId}: ${error.message}`,
        );
      });
    }, CALLBACK_AUTO_ACK_MS);
  };

  bot._callbackAckGuardInstalled = true;
}

async function applyUserRateLimit(bot, update, fromId, isCallback) {
  const result = isCallback
    ? rateLimitService.checkCallback(fromId)
    : update.message
      ? rateLimitService.checkMessage(fromId)
      : { allowed: true, warn: false };

  if (result.allowed) return true;

  if (isCallback) {
    bot.answerCallbackQuery(update.callback_query.id).catch(() => {});
  }

  if (result.warn) {
    const chatId = getUpdateChatId(update, isCallback);
    if (chatId) {
      const warnText = await t(fromId, "rate_limit.slow_down");
      bot.sendMessage(chatId, warnText, { parse_mode: "HTML" }).catch(() => {});
    }
  }
  return false;
}

function registerHardBlockGuard(bot) {
  installCallbackAckGuard(bot);
  const originalProcessUpdate = bot.processUpdate.bind(bot);

  bot.processUpdate = async function (update) {
    try {
      return await guardedProcessUpdate(update);
    } catch (error) {
      logger.error(
        "MIDDLEWARE",
        `processUpdate error: ${error.message}`,
        error,
      );
    }
  };

  async function guardedProcessUpdate(update) {
    let fromId = null;
    let isCallback = false;

    if (update.message && update.message.from) {
      fromId = String(update.message.from.id);
    } else if (update.callback_query && update.callback_query.from) {
      fromId = String(update.callback_query.from.id);
      isCallback = true;
      bot._scheduleCallbackAutoAck?.(update.callback_query.id);
    } else if (update.edited_message && update.edited_message.from) {
      fromId = String(update.edited_message.from.id);
    }

    if (fromId) {
      if (
        isCallback &&
        shouldDropDuplicateCallback(fromId, update.callback_query.data)
      ) {
        bot.answerCallbackQuery(update.callback_query.id).catch(() => {});
        return;
      }

      if (
        update.message?.text &&
        shouldDropDuplicateMessage(fromId, update.message.text)
      ) {
        logger.info(
          "MIDDLEWARE",
          `Dropped duplicate message from user ${fromId}`,
        );
        return;
      }

      if (isAdmin(fromId)) {
        return originalProcessUpdate(update);
      }

      const user = await getUserForGuard(fromId);

      if (await isMaintenanceModeEnabledForGuard(fromId)) {
        if (isLinkFetchUpdateDuringMaintenance(update, fromId, isCallback)) {
          if (user && user.approved === BLOCKED) {
            if (isCallback) {
              bot.answerCallbackQuery(update.callback_query.id).catch(() => {});
            }
            clearState(fromId);
            return;
          }
          if (!(await applyUserRateLimit(bot, update, fromId, isCallback))) {
            return;
          }
          return originalProcessUpdate(update);
        }

        clearState(fromId);

        const reply = await buildMaintenanceReply(fromId).catch(() => ({
          text: MAINTENANCE_FALLBACK_TEXT,
          alertText: MAINTENANCE_FALLBACK_ALERT,
          reply_markup: {
            inline_keyboard: [
              [{ text: "?? @Gamers_pay", url: "https://t.me/Gamers_pay" }],
            ],
          },
        }));
        const chatId = getUpdateChatId(update, isCallback);

        if (isCallback) {
          bot
            .answerCallbackQuery(
              update.callback_query.id,
              reply.alertText || MAINTENANCE_FALLBACK_ALERT,
              true,
            )
            .catch(() => {});
        }

        // Block EVERY non-admin update type (message, edited_message, callback, ...)
        if (chatId) {
          bot
            .sendMessage(chatId, reply.text, {
              parse_mode: "HTML",
              reply_markup: reply.reply_markup,
            })
            .catch((error) => {
              logger.error(
                "MIDDLEWARE",
                `Maintenance reply failed for user ${fromId}: ${error.message}`,
              );
            });
        }

        logger.info(
          "MIDDLEWARE",
          `Maintenance mode: blocked ${isCallback ? "callback" : update.message ? "message" : update.edited_message ? "edited_message" : "update"} from user ${fromId}`,
        );
        return;
      }

      // Hard block: approved === BLOCKED ? silently reject all interactions
      if (user && user.approved === BLOCKED) {
        if (isCallback) {
          bot.answerCallbackQuery(update.callback_query.id).catch(() => {});
        }
        clearState(fromId);
        logger.info(
          "MIDDLEWARE",
          `Hard block: dropped update from blocked user ${fromId}`,
        );
        return;
      }

      // Admin callback guard: non-admin, non-blocked users cannot access admin callbacks
      if (isCallback && isAdminCallback(update.callback_query.data)) {
        bot
          .answerCallbackQuery(
            update.callback_query.id,
            "? Access denied",
            true,
          )
          .catch(() => {});
        return;
      }

      if (!(await applyUserRateLimit(bot, update, fromId, isCallback))) {
        return;
      }
    }

    return originalProcessUpdate(update);
  }

  logger.info(
    "MIDDLEWARE",
    "Hard block guard and admin callback guard registered via processUpdate wrapper",
  );
}

async function requireApproved(telegramId, handleAction) {
  try {
    if (isAdmin(telegramId)) {
      return await handleAction();
    }

    const user = await getUserForGuard(telegramId);

    if (!user) {
      return null;
    }

    if (user.approved === BLOCKED) {
      logger.warn("MIDDLEWARE", `User ${telegramId} is blocked`);
      return null;
    }

    if (user.approved === PENDING) {
      const pendingMsg = await t(telegramId, "user.pending");
      return {
        type: "message",
        text: pendingMsg,
      };
    }

    if (user.approved === APPROVED) {
      return await handleAction();
    }
  } catch (error) {
    logger.error("MIDDLEWARE", `Error in requireApproved: ${error.message}`);
    return null;
  }
}

module.exports = {
  getState,
  setState,
  clearState,
  requireApproved,
  isAdmin,
  isAdminCallback,
  installCallbackAckGuard,
  getUserForGuard,
  isMaintenanceModeEnabled,
  isMaintenanceModeEnabledForGuard,
  primeMaintenanceGuard,
  invalidateMaintenanceGuardCache,
  registerHardBlockGuard,
  conversationState,
  recentCallbacks,
  recentMessages,
  userGuardCache,
};
