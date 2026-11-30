const userService = require("../../services/userService");
const settingsService = require("../../services/settingsService");
const { getState, setState, clearState } = require("../../bot/middleware");
const { t } = require("../../utils/i18n");
const {
  userBackButton,
  userMainMenu,
  packagesMenuWithButtons,
} = require("../../utils/keyboards");
const { getDatabase } = require("../../database/db");
const {
  insertLinkPurchaseEvent,
} = require("../../services/gearupIntegrationService");
const { notifyAdmins } = require("../../utils/notifyAdmins");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const {
  withKeyLock,
  isOperationInProgress,
} = require("../../utils/operationLock");

async function handlePackagesMenu(bot, chatId, telegramId) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    if (Number(user.is_vip || 0) === 1) {
      bot.sendMessage(chatId, await t(telegramId, "vip.cannot_buy_packages"), {
        parse_mode: "HTML",
      });
      return;
    }

    const packages = await settingsService.getPackages();
    const db = getDatabase();
    const userPackage = await db.one(
      "SELECT remaining_links FROM user_packages WHERE user_id = ?",
      [user.id],
    );

    if (packages.length === 0) {
      const noPackagesMsg = await t(telegramId, "package.no_packages");
      bot.sendMessage(chatId, noPackagesMsg, { parse_mode: "HTML" });
      return;
    }

    const headerMsg = await t(telegramId, "package.list_header");
    let message = "";
    message += `💰 🇺🇸 USD: $${(user.balance_usd || 0).toFixed(2)} | 🇪🇬 EGP: ${(user.balance_egp || 0).toFixed(2)} EGP\n`;
    message += `🔗 <b>${await t(telegramId, "stats.available_links").then((d) => d.substring(3, d.length))}:</b> ${userPackage?.remaining_links || 0}\n\n`;
    message += `${headerMsg}\n\n`;

    bot.sendMessage(chatId, message, {
      parse_mode: "HTML",
      ...(await packagesMenuWithButtons(packages)),
    });
  } catch (error) {
    logger.error("PACKAGE", `handlePackagesMenu error: ${error.message}`);
  }
}

async function handleBuyPackageUsd(bot, chatId, telegramId, packageId) {
  try {
    return await withKeyLock(`package:buy:${telegramId}`, () =>
      handleBuyPackageUsdLocked(bot, chatId, telegramId, packageId),
    );
  } catch (error) {
    if (isOperationInProgress(error)) {
      return bot.sendMessage(chatId, "Please wait, your purchase is processing.", {
        parse_mode: "HTML",
      });
    }
    throw error;
  }
}

async function handleBuyPackageUsdLocked(bot, chatId, telegramId, packageId) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    if (Number(user.is_vip || 0) === 1) {
      bot.sendMessage(chatId, await t(telegramId, "vip.cannot_buy_packages"), {
        parse_mode: "HTML",
      });
      return;
    }

    const db = getDatabase();
    const pkg = await db.one("SELECT * FROM packages WHERE id = ?", [
      packageId,
    ]);

    if (!pkg || pkg.package_type === "timed_infinity") {
      const notFoundMsg = await t(telegramId, "package.no_packages");
      bot.sendMessage(chatId, notFoundMsg, { parse_mode: "HTML" });
      return;
    }

    const balanceUsd = user.balance_usd || 0;
    if (balanceUsd < pkg.price) {
      const insufficientMsg = await t(
        telegramId,
        "package.insufficient_balance_usd",
        {
          price: pkg.price.toFixed(2),
          balance: balanceUsd.toFixed(2),
        },
      );
      bot.sendMessage(chatId, insufficientMsg, {
        parse_mode: "HTML",
      });
      return;
    }

    const balanceBefore = user.balance_usd || 0;
    const balanceEgpBefore = user.balance_egp || 0;
    const totalLinks = pkg.links_count + (pkg.free_links || 0);
    const purchasedAt = new Date().toISOString();

    // Bot statistics plan §5.2: the money-moving sequence (guarded debit ->
    // user_packages upsert -> purchase_records -> balance_history ->
    // LinkPurchased outbox event) runs in ONE transaction, so the event can
    // never be lost after the debit. Covered steps are all-or-nothing;
    // referral points, notifications and replies stay outside (below).
    const purchase = await db.transaction(
      async (tx) => {
        const debitResult = await tx.exec(
          "UPDATE users SET balance_usd = balance_usd - ?, balance = balance - ? WHERE telegram_id = ? AND balance_usd >= ?",
          [pkg.price, pkg.price, telegramId, pkg.price],
        );
        if (!debitResult.changes) return { ok: false };

        const updatedUser = await tx.one(
          "SELECT * FROM users WHERE telegram_id = ?",
          [telegramId],
        );
        const balanceAfter = updatedUser.balance_usd || 0;
        const balanceEgpAfter = updatedUser.balance_egp || 0;

        const existingPackage = await tx.one(
          "SELECT * FROM user_packages WHERE user_id = ?",
          [user.id],
        );
        const remainingAfter =
          (existingPackage?.remaining_links || 0) + totalLinks;

        if (existingPackage) {
          await tx.exec(
            "UPDATE user_packages SET remaining_links = remaining_links + ?, links_count = links_count + ?, purchased_at = ? WHERE user_id = ?",
            [totalLinks, totalLinks, purchasedAt, user.id],
          );
        } else {
          await tx.exec(
            "INSERT INTO user_packages (user_id, links_count, remaining_links, purchased_at) VALUES (?, ?, ?, ?)",
            [user.id, totalLinks, totalLinks, purchasedAt],
          );
        }

        const purchaseInsert = await tx.exec(
          "INSERT INTO purchase_records (user_id, package_id, links_purchased, package_price, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            user.id,
            pkg.id,
            pkg.links_count,
            pkg.price,
            balanceBefore,
            balanceAfter,
            balanceEgpBefore,
            balanceEgpAfter,
            "completed",
            purchasedAt,
          ],
        );
        const purchaseRecordId = Number(purchaseInsert.lastInsertRowid);

        await tx.exec(
          `INSERT INTO balance_history
            (user_id, action_type, action_id, amount_usd, amount_egp,
             balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, created_at)
           VALUES (?, 'purchase', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            user.id,
            `pkg_usd_${purchaseRecordId}`,
            -pkg.price,
            0,
            balanceBefore,
            balanceAfter,
            balanceEgpBefore,
            balanceEgpAfter,
            purchasedAt,
          ],
        );

        await insertLinkPurchaseEvent(tx, {
          id: purchaseRecordId,
          currency: "USD",
          amount: pkg.price,
          package_id: pkg.id,
          quantity: pkg.links_count,
          created_at: purchasedAt,
        });

        return { ok: true, purchaseRecordId, balanceAfter, remainingAfter };
      },
      { lockResource: "midasbuy:integration-events" },
    );

    if (!purchase.ok) {
      const latestBalance = await userService.getBalanceUsd(telegramId);
      const insufficientMsg = await t(
        telegramId,
        "package.insufficient_balance_usd",
        {
          price: pkg.price.toFixed(2),
          balance: latestBalance.toFixed(2),
        },
      );
      bot.sendMessage(chatId, insufficientMsg, { parse_mode: "HTML" });
      return;
    }

    const purchaseRecordId = purchase.purchaseRecordId;
    const balanceAfter = purchase.balanceAfter;
    const remainingAfter = purchase.remainingAfter;

    try {
      const referralService = require("../../services/referralService");
      await referralService.awardPurchasePoints({
        buyerUserId: user.id,
        purchaseRecordId,
        usdAmount: pkg.price,
        egpAmount: 0,
        bot,
      });
    } catch (refErr) {
      logger.error("PACKAGE", `referral points USD: ${refErr.message}`);
    }

    const successMsg = await t(telegramId, "package.purchase_success_usd", {
      links: String(totalLinks),
      total: String(remainingAfter),
      balance: balanceAfter.toFixed(2),
    });
    bot.sendMessage(chatId, successMsg, {
      parse_mode: "HTML",
    });

    await notifyAdmins(
      bot,
      `🛒 <b>Package Purchased (USD)</b>\n` +
        `👤 User ${user.first_name || user.username} (<code>${telegramId}</code>)\n` +
        `📦 Package: <b>${pkg.name || totalLinks + " links"}</b> (${totalLinks} links)\n` +
        `💵 Cost: <b>$${pkg.price.toFixed(2)} USD</b>`,
    );
  } catch (error) {
    logger.error("PACKAGE", `handleBuyPackageUsd error: ${error.message}`);
    const errMsg = await t(telegramId, "package.purchase_failed");
    bot.sendMessage(chatId, errMsg, { parse_mode: "HTML" });
  }
}

async function handleBuyPackageEgp(bot, chatId, telegramId, packageId) {
  try {
    return await withKeyLock(`package:buy:${telegramId}`, () =>
      handleBuyPackageEgpLocked(bot, chatId, telegramId, packageId),
    );
  } catch (error) {
    if (isOperationInProgress(error)) {
      return bot.sendMessage(chatId, "Please wait, your purchase is processing.", {
        parse_mode: "HTML",
      });
    }
    throw error;
  }
}

async function handleBuyPackageEgpLocked(bot, chatId, telegramId, packageId) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    if (Number(user.is_vip || 0) === 1) {
      bot.sendMessage(chatId, await t(telegramId, "vip.cannot_buy_packages"), {
        parse_mode: "HTML",
      });
      return;
    }

    const db = getDatabase();
    const pkg = await db.one("SELECT * FROM packages WHERE id = ?", [
      packageId,
    ]);

    if (!pkg || pkg.package_type === "timed_infinity") {
      const notFoundMsg = await t(telegramId, "package.no_packages");
      bot.sendMessage(chatId, notFoundMsg, { parse_mode: "HTML" });
      return;
    }

    const egpPrice = pkg.price_egp;
    const balanceEgp = user.balance_egp || 0;

    if (balanceEgp < egpPrice) {
      const insufficientMsg = await t(
        telegramId,
        "package.insufficient_balance_egp",
        {
          price: egpPrice.toFixed(2),
          balance: balanceEgp.toFixed(2),
        },
      );
      bot.sendMessage(chatId, insufficientMsg, {
        parse_mode: "HTML",
      });
      return;
    }

    const totalLinks = pkg.links_count + (pkg.free_links || 0);

    const balanceUsdBefore = user.balance_usd || 0;
    const balanceEgpBefore = user.balance_egp || 0;
    const purchasedAt = new Date().toISOString();

    // Bot statistics plan §5.2: same single-transaction wrap as the USD path.
    // The event amount is the EGP amount actually debited (egpPrice) — never
    // purchase_records.package_price, which stores the USD price (§5.1).
    const purchase = await db.transaction(
      async (tx) => {
        const debitResult = await tx.exec(
          "UPDATE users SET balance_egp = balance_egp - ? WHERE telegram_id = ? AND balance_egp >= ?",
          [egpPrice, telegramId, egpPrice],
        );
        if (!debitResult.changes) return { ok: false };

        const updatedUser = await tx.one(
          "SELECT * FROM users WHERE telegram_id = ?",
          [telegramId],
        );
        const balanceUsdAfter = updatedUser.balance_usd || 0;
        const balanceEgpAfter = updatedUser.balance_egp || 0;

        const existingPackage = await tx.one(
          "SELECT * FROM user_packages WHERE user_id = ?",
          [user.id],
        );
        const remainingAfter =
          (existingPackage?.remaining_links || 0) + totalLinks;

        if (existingPackage) {
          await tx.exec(
            "UPDATE user_packages SET remaining_links = remaining_links + ?, links_count = links_count + ?, purchased_at = ? WHERE user_id = ?",
            [totalLinks, totalLinks, purchasedAt, user.id],
          );
        } else {
          await tx.exec(
            "INSERT INTO user_packages (user_id, links_count, remaining_links, purchased_at) VALUES (?, ?, ?, ?)",
            [user.id, totalLinks, totalLinks, purchasedAt],
          );
        }

        const purchaseInsert = await tx.exec(
          "INSERT INTO purchase_records (user_id, package_id, links_purchased, package_price, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            user.id,
            pkg.id,
            pkg.links_count,
            pkg.price,
            balanceUsdBefore,
            balanceUsdAfter,
            balanceEgpBefore,
            balanceEgpAfter,
            "completed",
            purchasedAt,
          ],
        );
        const purchaseRecordId = Number(purchaseInsert.lastInsertRowid);

        await tx.exec(
          `INSERT INTO balance_history
            (user_id, action_type, action_id, amount_usd, amount_egp,
             balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, created_at)
           VALUES (?, 'purchase', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            user.id,
            `pkg_egp_${purchaseRecordId}`,
            0,
            -egpPrice,
            balanceUsdBefore,
            balanceUsdAfter,
            balanceEgpBefore,
            balanceEgpAfter,
            purchasedAt,
          ],
        );

        await insertLinkPurchaseEvent(tx, {
          id: purchaseRecordId,
          currency: "EGP",
          amount: egpPrice,
          package_id: pkg.id,
          quantity: pkg.links_count,
          created_at: purchasedAt,
        });

        return { ok: true, purchaseRecordId, balanceEgpAfter, remainingAfter };
      },
      { lockResource: "midasbuy:integration-events" },
    );

    if (!purchase.ok) {
      const latestBalance = await userService.getBalanceEgp(telegramId);
      const insufficientMsg = await t(
        telegramId,
        "package.insufficient_balance_egp",
        {
          price: egpPrice.toFixed(2),
          balance: latestBalance.toFixed(2),
        },
      );
      bot.sendMessage(chatId, insufficientMsg, { parse_mode: "HTML" });
      return;
    }

    const purchaseRecordId = purchase.purchaseRecordId;
    const balanceEgpAfter = purchase.balanceEgpAfter;
    const remainingAfter = purchase.remainingAfter;

    try {
      const referralService = require("../../services/referralService");
      await referralService.awardPurchasePoints({
        buyerUserId: user.id,
        purchaseRecordId,
        usdAmount: 0,
        egpAmount: egpPrice,
        bot,
      });
    } catch (refErr) {
      logger.error("PACKAGE", `referral points EGP: ${refErr.message}`);
    }

    const successMsg = await t(telegramId, "package.purchase_success_egp", {
      links: String(totalLinks),
      total: String(remainingAfter),
      balance: balanceEgpAfter.toFixed(2),
    });
    bot.sendMessage(chatId, successMsg, {
      parse_mode: "HTML",
    });

    await notifyAdmins(
      bot,
      `🛒 <b>Package Purchased (EGP)</b>\n` +
        `👤 User ${user.first_name || user.username} (<code>${telegramId}</code>)\n` +
        `📦 Package: <b>${pkg.name || totalLinks + " links"}</b> (${totalLinks} links)\n` +
        `💵 Cost: <b>${egpPrice.toFixed(2)} EGP</b>`,
    );
  } catch (error) {
    logger.error("PACKAGE", `handleBuyPackageEgp error: ${error.message}`);
    const errMsg = await t(telegramId, "package.purchase_failed");
    bot.sendMessage(chatId, errMsg, { parse_mode: "HTML" });
  }
}

async function handleCallbackQuery(bot, query) {
  try {
    const chatId = query.message.chat.id;
    const telegramId = String(query.from.id);
    const data = query.data;

    if (data === "user:packages") {
      await handlePackagesMenu(bot, chatId, telegramId);
    } else if (data.startsWith("pkg:buy_usd:")) {
      const packageId = data.split(":")[2];
      await handleBuyPackageUsd(bot, chatId, telegramId, packageId);
    } else if (data.startsWith("pkg:buy_egp:")) {
      const packageId = data.split(":")[2];
      await handleBuyPackageEgp(bot, chatId, telegramId, packageId);
    } else if (data === "back:user_main") {
      const message = await t(telegramId, "welcome_message");
      await replaceMessage(bot, {
        chatId,
        messageId: query.message.message_id,
        text: message,
        options: { parse_mode: "HTML", ...userMainMenu() },
      });
    }

    bot.answerCallbackQuery(query.id);
  } catch (error) {
    logger.error("PACKAGE", `handleCallbackQuery error: ${error.message}`);
  }
}

function register(bot) {
  bot.on("callback_query", (query) => {
    const data = query.data;
    if (
      data === "user:packages" ||
      data.startsWith("pkg:buy_usd:") ||
      data.startsWith("pkg:buy_egp:")
    ) {
      handleCallbackQuery(bot, query);
    }
  });
}

module.exports = { register, handlePackagesMenu };
