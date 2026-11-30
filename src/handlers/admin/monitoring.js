const browserPoolService = require("../../services/browserPoolService");
const linkQueueService = require("../../services/linkQueueService");
const settingsService = require("../../services/settingsService");
const { formatQueueReport } = require("../../utils/formatter");
const {
  isAdmin,
  isMaintenanceModeEnabled,
  invalidateMaintenanceGuardCache,
} = require("../../bot/middleware");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");

const DASHBOARD_TTL_MS = 2000;
let _dashboardCache = null;

function replaceQueryMessage(bot, query, text, options = {}) {
  return replaceMessage(bot, {
    chatId: query.from.id,
    messageId: query.message.message_id,
    text,
    options,
  });
}

function formatVisitDistributionSuffix(entry, isLimit) {
  const parts = [];
  if (isLimit) parts.push("awaiting recycle");
  if ((entry.busy || 0) > 0) parts.push(`${entry.busy} is busy`);
  const activeNow = (entry.open || 0) - (entry.busy || 0);
  if (activeNow > 0) parts.push(`${activeNow} active now`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function maintenanceToggleButton(maintenanceOn) {
  return maintenanceOn
    ? {
      text: "🟢 Maintenance ON — tap to turn OFF",
      callback_data: "admin:toggle_maintenance",
    }
    : {
      text: "🔴 Maintenance OFF — tap to turn ON",
      callback_data: "admin:toggle_maintenance",
    };
}

function buildPoolKeyboard(maintenanceOn, { backCallback = "back:main", refreshCallback = "admin:pool_status" } = {}) {
  return {
    inline_keyboard: [
      [{ text: "🔄 Refresh", callback_data: refreshCallback }],
      [
        { text: "🕦 Reload Pool", callback_data: "admin:reload_pool" },
        maintenanceToggleButton(maintenanceOn),
      ],
      [{ text: "⬅️ Back", callback_data: backCallback }],
    ],
  };
}

async function loadPoolDashboard({ force = false } = {}) {
  const now = Date.now();
  if (
    !force &&
    _dashboardCache &&
    now - _dashboardCache.at < DASHBOARD_TTL_MS
  ) {
    return _dashboardCache.data;
  }
  const [poolStatus, queueStatus, maintenanceOn] = await Promise.all([
    browserPoolService.getPoolStatus(),
    linkQueueService.getQueueStatus(),
    isMaintenanceModeEnabled(),
  ]);
  const data = { poolStatus, queueStatus, maintenanceOn };
  _dashboardCache = { at: now, data };
  return data;
}

function buildPoolStatusMessage(poolStatus, queueStatus, maintenanceOn = false) {
  const serviceIcons = {
    Running: "✅",
    Busy: "⚙️",
    Preparing: "🕦",
    Recovering: "⚙️",
    Down: "🔴",
    Stopped: "🛑",
  };
  const serviceIcon = serviceIcons[poolStatus.serviceState] || "•";

  let message = `🖥 Visit Engine Status\n\n`;
  message += `Service: ${serviceIcon} ${poolStatus.serviceState}\n`;
  message += `Maintenance: ${maintenanceOn ? "🟢 ON" : "🔴 OFF"}\n`;
  message += `Probe browser: ${poolStatus.probeReady ? "UP" : "DOWN"}`;
  if (poolStatus.probeAccountId) {
    message += ` (account #${poolStatus.probeAccountId})`;
  }
  message += `\n`;
  const eligibleDenom = poolStatus.eligibleAccountCount ?? 0;
  message += `Eligible API accounts: ${eligibleDenom}\n`;
  const tokenHave = poolStatus.tokenStoreCount ?? 0;
  message += `Session tokens: ${tokenHave} in store (usable: ${eligibleDenom})`;
  if ((poolStatus.needingLoginCount || 0) > 0) {
    message += ` (need login: ${poolStatus.needingLoginCount})`;
  }
  message += `\n`;
  message += poolStatus.loginWorkerEnabled === false
    ? `Login gens: disabled (tokens added externally)\n`
    : `Login gens: ${poolStatus.loginGenerators || 0} open, ${poolStatus.activeLogins || 0} busy, queue ${poolStatus.loginQueueSize}${poolStatus.isBusyMode ? " (busy mode)" : ""}\n`;
  message += `━━━━━━━━━━━━━━━━━━\n`;
  message += `📊 Account Visit Distribution (DB)\n`;
  message += `━━━━━━━━━━━━━━━━━━\n`;

  const dist = poolStatus.visitDistribution || {};
  const limit = poolStatus.usageLimit ?? 5;
  let distTotal = 0;
  for (let i = 0; i <= limit; i++) {
    const entry = dist[i];
    if (!entry || entry.total === 0) continue;
    distTotal += entry.total;
    const suffix = formatVisitDistributionSuffix(entry, i === limit);
    message += `${i}/${limit} Visits → ${entry.total} accounts${suffix}\n`;
  }
  message += `Total: ${distTotal} active/recovery accounts\n`;

  message += `━━━━━━━━━━━━━━━━━━\n`;
  message += `📋 Link Queue\n`;
  message += `━━━━━━━━━━━━━━━━━━\n`;
  message += `Pending: ${queueStatus.pending}\n`;
  message += `Completed: ${queueStatus.completed}\n`;
  message += `Failed: ${queueStatus.failed}`;
  return message;
}

function register(bot) {
  bot.on("callback_query", async (query) => {
    if (query.data !== "admin:pool_status") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      await bot.answerCallbackQuery(query.id);
      const { poolStatus, queueStatus, maintenanceOn } =
        await loadPoolDashboard({ force: true });
      const message = buildPoolStatusMessage(
        poolStatus,
        queueStatus,
        maintenanceOn,
      );

      try {
        await replaceQueryMessage(bot, query, message, {
          parse_mode: "HTML",
          reply_markup: buildPoolKeyboard(maintenanceOn),
        });
      } catch (editError) {
        if (!editError.message?.includes("message is not modified")) {
          throw editError;
        }
      }
    } catch (error) {
      logger.error("ADMIN_MONITORING", `Status error: ${error.message}`);
      try {
        await bot.answerCallbackQuery(query.id, "Error loading status", true);
      } catch (_) { }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "admin:export_queue") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const { poolStatus, queueStatus } = await loadPoolDashboard({
        force: true,
      });
      const content = formatQueueReport(poolStatus, queueStatus);
      const buffer = Buffer.from(content, "utf-8");
      await bot.sendDocument(
        query.from.id,
        buffer,
        {
          caption: "📄 Queue Status Report",
          parse_mode: "HTML",
        },
        { filename: "queue_status.txt", contentType: "text/plain" },
      );
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_MONITORING", `Export queue error: ${error.message}`);
      try {
        await bot.sendMessage(
          query.from.id,
          "❌ Failed to generate report. Check server logs.",
        );
      } catch (e) { }
      bot.answerCallbackQuery(query.id, "Error exporting queue report", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "admin:toggle_maintenance") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const currentlyOn = await isMaintenanceModeEnabled();
      const nextValue = currentlyOn ? "0" : "1";
      await settingsService.setSetting("maintina", nextValue);
      invalidateMaintenanceGuardCache();
      _dashboardCache = null;

      const nowOn = nextValue === "1";
      await bot.answerCallbackQuery(
        query.id,
        nowOn ? "Maintenance turned ON" : "Maintenance turned OFF",
      );

      const { poolStatus, queueStatus } = await loadPoolDashboard({
        force: true,
      });
      const message = buildPoolStatusMessage(poolStatus, queueStatus, nowOn);

      // Keep back target based on where the admin opened status from
      const backCallback =
        query.message?.reply_markup?.inline_keyboard
          ?.flat()
          ?.find((b) => String(b.callback_data || "").startsWith("back:"))
          ?.callback_data || "back:main";
      const refreshCallback =
        backCallback === "back:stats_admin"
          ? "stats_admin:pool_status"
          : "admin:pool_status";

      await replaceQueryMessage(bot, query, message, {
        parse_mode: "HTML",
        reply_markup: buildPoolKeyboard(nowOn, {
          backCallback,
          refreshCallback,
        }),
      });

      logger.info(
        "ADMIN_MONITORING",
        `Maintenance toggled by admin → ${nowOn ? "ON" : "OFF"}`,
      );
    } catch (error) {
      logger.error(
        "ADMIN_MONITORING",
        `Toggle maintenance error: ${error.message}`,
      );
      try {
        await bot.answerCallbackQuery(query.id, "Error toggling maintenance", true);
      } catch (_) { }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "admin:reload_pool") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      await replaceQueryMessage(
        bot,
        query,
        "🕦 <b>Reload Engine Confirmation</b>\n\nThis will:\n• Restart the HelpInfo probe browser\n• Re-enqueue accounts missing session tokens\n• Keep login workers running\n\n⚠️ Current link processing will be interrupted.\n\nConfirm?",
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "✅ Yes, Reload",
                  callback_data: "admin:reload_pool_confirm",
                },
                { text: "❌ Cancel", callback_data: "admin:pool_status" },
              ],
            ],
          },
        },
      );
    } catch (error) {
      logger.error(
        "ADMIN_MONITORING",
        `Reload pool prompt error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "admin:reload_pool_confirm") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      bot.answerCallbackQuery(query.id, "🕦 Reloading pool...");

      const result = await browserPoolService.reloadPool();

      if (result.success) {
        await replaceQueryMessage(
          bot,
          query,
          `✅ <b>Engine Reloaded Successfully</b>\n\n` +
          `🕦 Probe browser restarted\n` +
          `📋 ${result.accountsEnqueued} accounts enqueued for token login\n` +
          `📎 Probe slots: ${result.poolSize}\n\n` +
          `Tokens mint asynchronously via loginWorker.`,
          {
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: "🌐 View Status",
                    callback_data: "admin:pool_status",
                  },
                  { text: "⬅️ Back", callback_data: "back:main" },
                ],
              ],
            },
          },
        );
      } else {
        await replaceQueryMessage(
          bot,
          query,
          `❌ <b>Pool Reload Failed</b>\n\nError: ${result.error}`,
          {
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [{ text: "⬅️ Back", callback_data: "admin:pool_status" }],
              ],
            },
          },
        );
      }

      logger.info(
        "ADMIN_MONITORING",
        `Pool reload by admin — success: ${result.success}`,
      );
    } catch (error) {
      logger.error(
        "ADMIN_MONITORING",
        `Reload pool confirm error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error reloading pool", true);
    }
  });
}

module.exports = {
  register,
  loadPoolDashboard,
  buildPoolStatusMessage,
  buildPoolKeyboard,
  maintenanceToggleButton,
};
