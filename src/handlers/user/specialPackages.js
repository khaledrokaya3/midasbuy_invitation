const userService = require("../../services/userService");
const settingsService = require("../../services/settingsService");
const { getDatabase } = require("../../database/db");
const {
  insertLinkPurchaseEvent,
} = require("../../services/gearupIntegrationService");
const { t } = require("../../utils/i18n");
const { notifyAdmins } = require("../../utils/notifyAdmins");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const {
  withKeyLock,
  isOperationInProgress,
} = require("../../utils/operationLock");
const {
  getInfiniteAccess,
  parseDate,
} = require("../../utils/infiniteAccess");
const { formatDurationLabel } = require("../../utils/duration");
const {
  userSpecialPackagesRootMenu,
  userTimedInfinityPackagesMenu,
  vipApplyConfirmKeyboard,
  vipApplicationDecisionKeyboard,
} = require("../../utils/keyboards");

async function showSpecialPackagesMenu(bot, chatId, telegramId, query = null) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    const header = await t(telegramId, "special.menu_header");
    let message = `${header}\n\n`;
    message += `💰 🇺🇸 USD: $${(user.balance_usd || 0).toFixed(2)} | 🇪🇬 EGP: ${(user.balance_egp || 0).toFixed(2)}\n`;

    const access = getInfiniteAccess(user);
    if (access.vip) {
      message += `\n⭐ ${await t(telegramId, "special.you_are_vip")}\n`;
    } else if (access.permanent) {
      message += `\n♾️ ${await t(telegramId, "special.you_have_permanent")}\n`;
    }
    if (access.timedActive && access.until) {
      message += `\n♾️ ${await t(telegramId, "special.timed_active", {
        until: access.until
          .toISOString()
          .replace("T", " ")
          .replace(/\.\d{3}Z$/, " UTC"),
      })}\n`;
    }

    message += `\n${await t(telegramId, "special.choose_option")}`;

    const opts = {
      parse_mode: "HTML",
      ...(await userSpecialPackagesRootMenu(telegramId, {
        isVip: Boolean(access.vip),
      })),
    };

    if (query?.message) {
      await replaceMessage(bot, {
        chatId,
        messageId: query.message.message_id,
        text: message,
        options: opts,
      });
      bot.answerCallbackQuery(query.id);
    } else {
      await bot.sendMessage(chatId, message, opts);
    }
  } catch (error) {
    logger.error(
      "SPECIAL_PKG",
      `showSpecialPackagesMenu error: ${error.message}`,
    );
  }
}

async function showTimedInfinityMenu(bot, chatId, telegramId, query = null) {
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    if (Number(user.is_vip || 0) === 1) {
      const msg = await t(telegramId, "vip.cannot_buy_packages");
      if (query?.message) {
        await replaceMessage(bot, {
          chatId,
          messageId: query.message.message_id,
          text: msg,
          options: {
            parse_mode: "HTML",
            ...(await userSpecialPackagesRootMenu(telegramId, {
              isVip: true,
            })),
          },
        });
        bot.answerCallbackQuery(query.id);
      } else {
        await bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
      }
      return;
    }

    const access = getInfiniteAccess(user);
    if (access.permanent) {
      const msg = await t(telegramId, "special.cannot_buy_timed_permanent");
      if (query?.message) {
        await replaceMessage(bot, {
          chatId,
          messageId: query.message.message_id,
          text: msg,
          options: {
            parse_mode: "HTML",
            ...(await userSpecialPackagesRootMenu(telegramId, {
              isVip: false,
            })),
          },
        });
        bot.answerCallbackQuery(query.id);
      } else {
        await bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
      }
      return;
    }

    const packages = await settingsService.getTimedInfinityPackages();
    let message = `${await t(telegramId, "special.timed_menu_header")}\n\n`;
    message += `💰 🇺🇸 USD: $${(user.balance_usd || 0).toFixed(2)} | 🇪🇬 EGP: ${(user.balance_egp || 0).toFixed(2)}\n`;

    if (access.timedActive && access.until) {
      message += `\n♾️ ${await t(telegramId, "special.timed_active", {
        until: access.until
          .toISOString()
          .replace("T", " ")
          .replace(/\.\d{3}Z$/, " UTC"),
      })}\n`;
    }

    if (packages.length === 0) {
      message += `\n${await t(telegramId, "special.no_timed_packs")}`;
    } else {
      message += `\n${await t(telegramId, "special.timed_list_header")}\n`;
      for (const pkg of packages) {
        message += `• ${pkg.name} — 🇺🇸 $${Number(pkg.price).toFixed(2)} / 🇪🇬 ${Number(pkg.price_egp).toFixed(2)}\n`;
      }
    }

    const opts = {
      parse_mode: "HTML",
      ...(await userTimedInfinityPackagesMenu(packages, telegramId)),
    };

    if (query?.message) {
      await replaceMessage(bot, {
        chatId,
        messageId: query.message.message_id,
        text: message,
        options: opts,
      });
      bot.answerCallbackQuery(query.id);
    } else {
      await bot.sendMessage(chatId, message, opts);
    }
  } catch (error) {
    logger.error("SPECIAL_PKG", `showTimedInfinityMenu error: ${error.message}`);
  }
}

async function handleVipApplyPrompt(bot, query) {
  const telegramId = String(query.from.id);
  const chatId = query.message.chat.id;
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return bot.answerCallbackQuery(query.id);

    if (Number(user.is_vip || 0) === 1) {
      return bot.answerCallbackQuery(
        query.id,
        await t(telegramId, "vip.already_vip"),
        true,
      );
    }

    const db = getDatabase();
    const pending = await db.one(
      "SELECT id FROM vip_applications WHERE user_id = ? AND status = 'pending'",
      [user.id],
    );
    if (pending) {
      return bot.answerCallbackQuery(
        query.id,
        await t(telegramId, "vip.already_pending"),
        true,
      );
    }

    const confirmText = await t(telegramId, "vip.confirm_prompt");
    await replaceMessage(bot, {
      chatId,
      messageId: query.message.message_id,
      text: confirmText,
      options: {
        parse_mode: "HTML",
        ...(await vipApplyConfirmKeyboard(telegramId)),
      },
    });
    bot.answerCallbackQuery(query.id);
  } catch (error) {
    logger.error("SPECIAL_PKG", `handleVipApplyPrompt error: ${error.message}`);
    bot.answerCallbackQuery(query.id, "Error", true);
  }
}

async function handleVipApplyConfirm(bot, query) {
  const telegramId = String(query.from.id);
  const chatId = query.message.chat.id;
  try {
    const user = await userService.getUserById(telegramId);
    if (!user) return bot.answerCallbackQuery(query.id);

    if (Number(user.is_vip || 0) === 1) {
      return bot.answerCallbackQuery(
        query.id,
        await t(telegramId, "vip.already_vip"),
        true,
      );
    }

    const db = getDatabase();
    const pending = await db.one(
      "SELECT id FROM vip_applications WHERE user_id = ? AND status = 'pending'",
      [user.id],
    );
    if (pending) {
      return bot.answerCallbackQuery(
        query.id,
        await t(telegramId, "vip.already_pending"),
        true,
      );
    }

    const inserted = await db.exec(
      "INSERT INTO vip_applications (user_id, status, created_at) VALUES (?, 'pending', ?)",
      [user.id, new Date().toISOString()],
    );

    const appRow = await db.one(
      "SELECT TOP 1 id FROM vip_applications WHERE user_id = ? AND status = 'pending' ORDER BY id DESC",
      [user.id],
    );
    const appId = appRow?.id ?? inserted?.insertId ?? null;

    const adminMsg =
      `⭐ <b>VIP Application</b>\n\n` +
      `User: @${user.username || "N/A"}\n` +
      `Name: ${user.full_name || "N/A"}\n` +
      `TG: <code>${user.telegram_id}</code>\n` +
      `DB ID: ${user.id}`;

    await notifyAdmins(bot, adminMsg, {
      parse_mode: "HTML",
      ...(appId
        ? vipApplicationDecisionKeyboard(appId)
        : {}),
    });

    await bot.sendMessage(
      chatId,
      await t(telegramId, "vip.application_sent"),
      { parse_mode: "HTML" },
    );
    await showSpecialPackagesMenu(bot, chatId, telegramId);
    bot.answerCallbackQuery(query.id);
  } catch (error) {
    logger.error("SPECIAL_PKG", `handleVipApplyConfirm error: ${error.message}`);
    bot.answerCallbackQuery(query.id, "Error", true);
  }
}

async function extendTimedInfinity(db, userId, durationMinutes) {
  const minutes = Math.max(0, Number(durationMinutes) || 0);
  // Stack on remaining active time in SQL so timezone / driver Date quirks
  // cannot reset the clock to "now + pack only".
  await db.exec(
    `UPDATE users
     SET infinite_links_until = DATEADD(
       minute,
       ?,
       CASE
         WHEN infinite_links_until IS NOT NULL
          AND infinite_links_until > SYSUTCDATETIME()
         THEN infinite_links_until
         ELSE SYSUTCDATETIME()
       END
     )
     WHERE id = ?`,
    [minutes, userId],
  );
  const row = await db.one(
    "SELECT infinite_links_until FROM users WHERE id = ?",
    [userId],
  );
  return parseDate(row?.infinite_links_until) || new Date();
}

async function buyTimedPack(bot, chatId, telegramId, packageId, currency) {
  return withKeyLock(`spkg:buy:${telegramId}`, async () => {
    const user = await userService.getUserById(telegramId);
    if (!user) return;

    if (Number(user.is_vip || 0) === 1) {
      bot.sendMessage(chatId, await t(telegramId, "vip.cannot_buy_packages"), {
        parse_mode: "HTML",
      });
      return;
    }

    if (Number(user.infinite_links || 0) === 1) {
      bot.sendMessage(
        chatId,
        await t(telegramId, "special.cannot_buy_timed_permanent"),
        { parse_mode: "HTML" },
      );
      return;
    }

    const db = getDatabase();
    const pkg = await db.one(
      "SELECT * FROM packages WHERE id = ? AND active = 1 AND package_type = 'timed_infinity'",
      [packageId],
    );
    if (!pkg || !pkg.duration_minutes) {
      bot.sendMessage(
        chatId,
        await t(telegramId, "special.pack_not_found"),
        { parse_mode: "HTML" },
      );
      return;
    }

    const isUsd = currency === "usd";
    const price = isUsd ? Number(pkg.price) : Number(pkg.price_egp);
    const balance = isUsd
      ? Number(user.balance_usd || 0)
      : Number(user.balance_egp || 0);

    if (balance < price) {
      const key = isUsd
        ? "package.insufficient_balance_usd"
        : "package.insufficient_balance_egp";
      bot.sendMessage(
        chatId,
        await t(telegramId, key, {
          price: price.toFixed(2),
          balance: balance.toFixed(2),
        }),
        { parse_mode: "HTML" },
      );
      return;
    }

    const balanceUsdBefore = Number(user.balance_usd || 0);
    const balanceEgpBefore = Number(user.balance_egp || 0);
    const purchasedAt = new Date().toISOString();

    // Bot statistics plan §5.2: guarded debit -> infinity extension ->
    // purchase_records -> balance_history -> LinkPurchased outbox event in
    // ONE transaction. The event amount is the handler-side price in the
    // debited currency (purchase_records.package_price always stores the USD
    // price); quantity is 0 — a timed pack grants time, not links (§5.1).
    const purchase = await db.transaction(
      async (tx) => {
        let balanceUsdAfter = balanceUsdBefore;
        let balanceEgpAfter = balanceEgpBefore;

        if (isUsd) {
          const debitResult = await tx.exec(
            "UPDATE users SET balance_usd = balance_usd - ?, balance = balance - ? WHERE id = ? AND balance_usd >= ?",
            [price, price, user.id, price],
          );
          if (!debitResult.changes) return { ok: false };
        } else {
          const debitResult = await tx.exec(
            "UPDATE users SET balance_egp = balance_egp - ? WHERE id = ? AND balance_egp >= ?",
            [price, user.id, price],
          );
          if (!debitResult.changes) return { ok: false };
        }
        const updated = await tx.one("SELECT * FROM users WHERE id = ?", [
          user.id,
        ]);
        balanceUsdAfter = Number(updated.balance_usd || 0);
        balanceEgpAfter = Number(updated.balance_egp || 0);

        const until = await extendTimedInfinity(
          tx,
          user.id,
          pkg.duration_minutes,
        );

        const purchaseInsert = await tx.exec(
          "INSERT INTO purchase_records (user_id, package_id, links_purchased, package_price, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            user.id,
            pkg.id,
            0,
            Number(pkg.price),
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
           VALUES (?, 'timed_infinity_purchase', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            user.id,
            `spkg_${isUsd ? "usd" : "egp"}_${purchaseRecordId}`,
            isUsd ? -price : 0,
            isUsd ? 0 : -price,
            balanceUsdBefore,
            balanceUsdAfter,
            balanceEgpBefore,
            balanceEgpAfter,
            purchasedAt,
          ],
        );

        await insertLinkPurchaseEvent(tx, {
          id: purchaseRecordId,
          currency: isUsd ? "USD" : "EGP",
          amount: price,
          package_id: pkg.id,
          quantity: 0,
          created_at: purchasedAt,
        });

        return { ok: true, until };
      },
      { lockResource: "midasbuy:integration-events" },
    );

    if (!purchase.ok) {
      bot.sendMessage(
        chatId,
        await t(
          telegramId,
          isUsd
            ? "package.insufficient_balance_usd"
            : "package.insufficient_balance_egp",
          {
            price: price.toFixed(2),
            balance: (isUsd ? balanceUsdBefore : balanceEgpBefore).toFixed(2),
          },
        ),
        { parse_mode: "HTML" },
      );
      return;
    }

    const until = purchase.until;
    const untilStr = until
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d{3}Z$/, " UTC");
    bot.sendMessage(
      chatId,
      await t(telegramId, "special.purchase_success", {
        duration: formatDurationLabel(pkg.duration_minutes),
        until: untilStr,
      }),
      { parse_mode: "HTML" },
    );

    await notifyAdmins(
      bot,
      `♾️ Timed Infinity purchase\n@${user.username || "N/A"} (${user.telegram_id})\n` +
        `${pkg.name} — ${isUsd ? `$${price.toFixed(2)}` : `${price.toFixed(2)} EGP`}\n` +
        `Until: ${untilStr}`,
    );
  });
}

function register(bot) {
  bot.on("callback_query", async (query) => {
    const data = query.data;
    if (!data) return;

    try {
      if (data === "user:special_packages") {
        await showSpecialPackagesMenu(
          bot,
          query.message.chat.id,
          String(query.from.id),
          query,
        );
        return;
      }
      if (data === "user:timed_infinity") {
        await showTimedInfinityMenu(
          bot,
          query.message.chat.id,
          String(query.from.id),
          query,
        );
        return;
      }
      if (data === "user:vip_apply") {
        await handleVipApplyPrompt(bot, query);
        return;
      }
      if (data === "user:vip_apply_confirm") {
        await handleVipApplyConfirm(bot, query);
        return;
      }
      if (data === "user:vip_apply_cancel") {
        await showSpecialPackagesMenu(
          bot,
          query.message.chat.id,
          String(query.from.id),
          query,
        );
        return;
      }
      if (data.startsWith("spkg:buy_usd:")) {
        const id = data.split(":")[2];
        bot.answerCallbackQuery(query.id);
        try {
          await buyTimedPack(
            bot,
            query.message.chat.id,
            String(query.from.id),
            id,
            "usd",
          );
        } catch (error) {
          if (isOperationInProgress(error)) {
            bot.sendMessage(
              query.message.chat.id,
              "Please wait, your purchase is processing.",
            );
          } else throw error;
        }
        return;
      }
      if (data.startsWith("spkg:buy_egp:")) {
        const id = data.split(":")[2];
        bot.answerCallbackQuery(query.id);
        try {
          await buyTimedPack(
            bot,
            query.message.chat.id,
            String(query.from.id),
            id,
            "egp",
          );
        } catch (error) {
          if (isOperationInProgress(error)) {
            bot.sendMessage(
              query.message.chat.id,
              "Please wait, your purchase is processing.",
            );
          } else throw error;
        }
      }
    } catch (error) {
      logger.error("SPECIAL_PKG", `callback error: ${error.message}`);
    }
  });
}

module.exports = {
  register,
  showSpecialPackagesMenu,
};
