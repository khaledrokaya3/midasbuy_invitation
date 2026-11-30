const userService = require("../../services/userService");
const settingsService = require("../../services/settingsService");
const { getDatabase } = require("../../database/db");
const { getState, clearState } = require("../../bot/middleware");
const { t } = require("../../utils/i18n");
const {
  statsOverviewKeyboard,
  depositHistoryPaginationKeyboard,
  linkUsagePaginationKeyboard,
  purchaseHistoryBackKeyboard,
  availableLinksKeyboard,
  userMainMenu,
} = require("../../utils/keyboards");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const {
  getInfiniteAccess,
  formatInfiniteDisplay,
} = require("../../utils/infiniteAccess");

const DEPOSITS_PER_PAGE = 10;
const MAX_DEPOSIT_PAGES = 200;
const LINKS_PER_PAGE = 10;
const MAX_LINK_PAGES = 2;

function toDateOnly(value) {
  if (!value) return "N/A";
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? "N/A" : d.toISOString().slice(0, 10);
  }
  if (typeof value === "string") {
    return value.length >= 10 ? value.slice(0, 10) : value;
  }
  if (typeof value?.toISOString === "function") {
    try {
      return value.toISOString().slice(0, 10);
    } catch {
      return "N/A";
    }
  }
  return "N/A";
}

function replaceQueryMessage(bot, query, text, options = {}) {
  return replaceMessage(bot, {
    chatId: query.message.chat.id,
    messageId: query.message.message_id,
    text,
    options,
  });
}

async function handleStatisticsOverview(bot, query, telegramId) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const db = getDatabase();
    const userPackage = await db.one(
      "SELECT * FROM user_packages WHERE user_id = ?",
      [user.id],
    );

    const balanceUsd = (user.balance_usd || 0).toFixed(2);
    const balanceEgp = (user.balance_egp || 0).toFixed(2);
    const remainingLinks = userPackage?.remaining_links || 0;
    const totalLinks = userPackage?.links_count || 0;
    const linksUsed = totalLinks - remainingLinks;
    const remainingDisplay =
      formatInfiniteDisplay(getInfiniteAccess(user)) || String(remainingLinks);

    const message = await t(telegramId, "stats.overview_full", {
      balanceUsd,
      balanceEgp,
      remainingLinks: remainingDisplay,
      totalLinks: String(totalLinks),
      linksUsed: String(linksUsed > 0 ? linksUsed : 0),
    });
    if (query?.message) {
      await replaceQueryMessage(bot, query, message, {
        parse_mode: "HTML",
        ...statsOverviewKeyboard(),
      });
    } else {
      await bot.sendMessage(query, message, {
        parse_mode: "HTML",
        ...statsOverviewKeyboard(),
      });
    }
  } catch (error) {
    logger.error("STATS", `handleStatisticsOverview error: ${error.message}`);
  }
}

async function handleDepositHistory(bot, query, telegramId, page = 1) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const db = getDatabase();
    const deposits = await db.all(
      "SELECT * FROM deposits WHERE user_id = ? AND status = ? ORDER BY created_at DESC",
      [user.id, "confirmed"],
    );

    if (deposits.length === 0) {
      const noDepMsg = await t(telegramId, "stats.no_deposits");
      await replaceQueryMessage(bot, query, noDepMsg, {
        parse_mode: "HTML",
        ...purchaseHistoryBackKeyboard(),
      });
      return;
    }

    const totalItems = Math.min(
      deposits.length,
      DEPOSITS_PER_PAGE * MAX_DEPOSIT_PAGES,
    );
    const totalPages = Math.ceil(totalItems / DEPOSITS_PER_PAGE);
    const startIdx = (page - 1) * DEPOSITS_PER_PAGE;
    const endIdx = Math.min(startIdx + DEPOSITS_PER_PAGE, totalItems);

    let message = (await t(telegramId, "stats.deposits_header")) + "\n\n";
    for (let i = startIdx; i < endIdx; i++) {
      const d = deposits[i];
      const methodLabel =
        d.method === "binance_internal"
          ? "🏦 Binance"
          : d.method === "vodafone"
            ? "🔴 Vodafone"
            : d.method;
      const currencySymbol = d.currency === "egp" ? "EGP" : "USD";
      const amountDisplay =
        d.currency === "egp"
          ? `${d.egp_amount.toFixed(2)}`
          : `$${d.amount.toFixed(2)}`;
      const dateStr = toDateOnly(d.created_at);
      message += `${i + 1}. ${methodLabel} | ${amountDisplay} ${currencySymbol} | ${dateStr}\n\n`;
    }
    const pageInfo = await t(telegramId, "stats.page_info", {
      page: String(page),
      totalPages: String(totalPages),
    });
    message += `${pageInfo}`;

    await replaceQueryMessage(bot, query, message, {
      parse_mode: "HTML",
      ...depositHistoryPaginationKeyboard(page, totalPages),
    });
  } catch (error) {
    logger.error("STATS", `handleDepositHistory error: ${error.message}`);
  }
}

async function handlePurchaseHistory(bot, query, telegramId) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const db = getDatabase();
    const userOrders = await db.all(
      "SELECT * FROM purchase_records WHERE user_id = ? ORDER BY created_at DESC",
      [user.id],
    );

    if (userOrders.length === 0) {
      const noPurMsg = await t(telegramId, "stats.no_purchases");
      await replaceQueryMessage(bot, query, noPurMsg, {
        parse_mode: "HTML",
        ...purchaseHistoryBackKeyboard(),
      });
      return;
    }

    let message = (await t(telegramId, "stats.purchases_header")) + "\n\n";
    for (let i = 0; i < userOrders.length; i++) {
      const order = userOrders[i];
      const dateStr = toDateOnly(order.created_at);
      const priceDisplay =
        order.balance_usd_before > order.balance_usd_after
          ? `🇺🇸 $${(order.balance_usd_before - order.balance_usd_after).toFixed(2)}`
          : `🇪🇬 ${order.balance_egp_before > order.balance_egp_after ? (order.balance_egp_before - order.balance_egp_after).toFixed(2) : "0"}`;
      message += `<b>${order.links_purchased} Links</b> | ${dateStr} | ${priceDisplay}\n`;
    }

    await replaceQueryMessage(bot, query, message, {
      parse_mode: "HTML",
      ...purchaseHistoryBackKeyboard(),
    });
  } catch (error) {
    logger.error("STATS", `handlePurchaseHistory error: ${error.message}`);
  }
}

async function handleLinkUsage(bot, query, telegramId, page = 1) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const db = getDatabase();
    const linkUsages = await db.all(
      "SELECT * FROM link_usage_detailed WHERE user_id = ? ORDER BY created_at DESC",
      [user.id],
    );

    if (linkUsages.length === 0) {
      const noLinkMsg = await t(telegramId, "stats.no_links");
      await replaceQueryMessage(bot, query, noLinkMsg, {
        parse_mode: "HTML",
        ...purchaseHistoryBackKeyboard(),
      });
      return;
    }

    const totalItems = Math.min(
      linkUsages.length,
      LINKS_PER_PAGE * MAX_LINK_PAGES,
    );
    const totalPages = Math.ceil(totalItems / LINKS_PER_PAGE);
    const startIdx = (page - 1) * LINKS_PER_PAGE;
    const endIdx = Math.min(startIdx + LINKS_PER_PAGE, totalItems);

    let message = (await t(telegramId, "stats.links_header")) + "\n\n";
    for (let i = startIdx; i < endIdx; i++) {
      const lu = linkUsages[i];
      const linkUrl = String(lu.link_url || "");
      const linkTruncated =
        linkUrl.length > 40
          ? "..." + linkUrl.substring(40, linkUrl.length)
          : linkUrl || "N/A";
      const statusIcon =
        lu.status === "completed"
          ? "✅"
          : lu.status === "processing"
            ? "⚙️"
            : lu.status === "failed"
              ? "❌"
              : "🕦";
      const dateStr = toDateOnly(lu.created_at);
      message += `<b>${linkTruncated}</b> | ${statusIcon} | ${dateStr} | ${lu.visits_completed} / ${lu.total_visits_needed}\n\n`;
    }
    const pageInfo = await t(telegramId, "stats.page_info", {
      page: String(page),
      totalPages: String(totalPages),
    });
    message += `${pageInfo}`;

    await replaceQueryMessage(bot, query, message, {
      parse_mode: "HTML",
      ...linkUsagePaginationKeyboard(page, totalPages),
    });
  } catch (error) {
    logger.error("STATS", `handleLinkUsage error: ${error.message}`);
  }
}

async function handleCallbackQuery(bot, query) {
  try {
    const chatId = query.message.chat.id;
    const telegramId = String(query.from.id);
    const data = query.data;

    if (data === "user:statistics") {
      await handleStatisticsOverview(bot, query, telegramId);
    } else if (data === "stats:deposits") {
      await handleDepositHistory(bot, query, telegramId, 1);
    } else if (data.startsWith("stats:deposits:page:")) {
      const page = parseInt(data.split(":")[3]);
      await handleDepositHistory(bot, query, telegramId, page);
    } else if (data === "stats:purchases") {
      await handlePurchaseHistory(bot, query, telegramId);
    } else if (data === "stats:links") {
      await handleLinkUsage(bot, query, telegramId, 1);
    } else if (data.startsWith("stats:links:page:")) {
      const page = parseInt(data.split(":")[3]);
      await handleLinkUsage(bot, query, telegramId, page);
    }
    bot.answerCallbackQuery(query.id);
  } catch (error) {
    logger.error("STATS", `handleCallbackQuery error: ${error.message}`);
  }
}

function register(bot) {
  bot.on("callback_query", (query) => {
    const data = query.data;
    if (
      data === "user:statistics" ||
      data === "stats:deposits" ||
      data.startsWith("stats:deposits:page:") ||
      data === "stats:purchases" ||
      data === "stats:links" ||
      data.startsWith("stats:links:page:")
    ) {
      handleCallbackQuery(bot, query);
    }
  });
}

module.exports = { register, handleStatisticsOverview };
