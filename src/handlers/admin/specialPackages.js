const settingsService = require("../../services/settingsService");
const { getDatabase } = require("../../database/db");
const {
  getState,
  setState,
  clearState,
  isAdmin,
} = require("../../bot/middleware");
const {
  adminSpecialPackagesMenu,
  adminTimedPacksMenu,
  adminVipApplicationsMenu,
  adminVipUsersMenu,
  cancelKeyboard,
  backButton,
  VIP_USERS_PER_PAGE,
} = require("../../utils/keyboards");
const { getInputExample } = require("../../utils/inputExamples");
const { t } = require("../../utils/i18n");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const { formatDurationLabel } = require("../../utils/duration");

async function showAdminSpecialMenu(bot, chatId, query = null) {
  if (query?.from?.id) clearState(query.from.id);
  else clearState(chatId);
  const text =
    "⭐ <b>Special Packages</b>\n\nManage timed Infinity packs and VIP applications.";
  const opts = {
    parse_mode: "HTML",
    ...adminSpecialPackagesMenu(),
  };
  if (query?.message) {
    await replaceMessage(bot, {
      chatId,
      messageId: query.message.message_id,
      text,
      options: opts,
    });
    bot.answerCallbackQuery(query.id);
  } else {
    await bot.sendMessage(chatId, text, opts);
  }
}

async function showTimedPacks(bot, chatId, query = null) {
  const packages = await settingsService.getTimedInfinityPackages();
  let text = "♾️ <b>Timed Infinity Packs</b>\n\n";
  if (!packages.length) {
    text += "No timed packs yet. Tap Add to create one.";
  } else {
    for (const pkg of packages) {
      text += `#${pkg.id} ${pkg.name}\n`;
      text += `   🇺🇸 $${Number(pkg.price).toFixed(2)} | 🇪🇬 ${Number(pkg.price_egp).toFixed(2)} EGP\n\n`;
    }
  }
  const opts = {
    parse_mode: "HTML",
    ...adminTimedPacksMenu(packages),
  };
  if (query?.message) {
    await replaceMessage(bot, {
      chatId,
      messageId: query.message.message_id,
      text,
      options: opts,
    });
    bot.answerCallbackQuery(query.id);
  } else {
    await bot.sendMessage(chatId, text, opts);
  }
}

async function showVipApplications(bot, chatId, query = null) {
  const db = getDatabase();
  const apps = await db.all(
    `SELECT a.id, a.user_id, a.status, a.created_at,
            u.telegram_id, u.username, u.full_name
     FROM vip_applications a
     INNER JOIN users u ON u.id = a.user_id
     WHERE a.status = 'pending'
     ORDER BY a.created_at ASC`,
  );
  let text = "⭐ <b>VIP Applications</b>\n\n";
  if (!apps.length) {
    text += "No pending VIP applications.";
  } else {
    for (const a of apps) {
      text += `#${a.id} @${a.username || "N/A"} (<code>${a.telegram_id}</code>)\n`;
      text += `   ${a.full_name || "N/A"} — DB ${a.user_id}\n\n`;
    }
  }
  const opts = {
    parse_mode: "HTML",
    ...adminVipApplicationsMenu(apps),
  };
  if (query?.message) {
    await replaceMessage(bot, {
      chatId,
      messageId: query.message.message_id,
      text,
      options: opts,
    });
    bot.answerCallbackQuery(query.id);
  } else {
    await bot.sendMessage(chatId, text, opts);
  }
}

async function showVipUsers(bot, chatId, query = null, page = 1) {
  const db = getDatabase();
  const allUsers = await db.all(
    `SELECT id, telegram_id, username, full_name, vip_unpaid_links, vip_paid_links
     FROM users WHERE is_vip = 1 ORDER BY id ASC`,
  );
  const totalUsers = allUsers.length;
  const totalPages = Math.max(1, Math.ceil(totalUsers / VIP_USERS_PER_PAGE));
  const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const startIdx = (safePage - 1) * VIP_USERS_PER_PAGE;
  const pageUsers = allUsers.slice(startIdx, startIdx + VIP_USERS_PER_PAGE);

  let text = `👑 <b>VIP Users</b> (Page ${safePage}/${totalPages})\n\n`;
  if (!totalUsers) {
    text += "No VIP users.";
  } else {
    for (const u of pageUsers) {
      text += `@${u.username || "N/A"} (<code>${u.telegram_id}</code>)\n`;
      text += `   Unpaid: ${Number(u.vip_unpaid_links || 0)} | Paid: ${Number(u.vip_paid_links || 0)}\n\n`;
    }
  }
  const opts = {
    parse_mode: "HTML",
    ...adminVipUsersMenu(pageUsers, safePage, totalPages),
  };
  if (query?.message) {
    await replaceMessage(bot, {
      chatId,
      messageId: query.message.message_id,
      text,
      options: opts,
    });
    bot.answerCallbackQuery(query.id);
  } else {
    await bot.sendMessage(chatId, text, opts);
  }
}

async function resolveVipApplication(
  bot,
  query,
  chatId,
  { appId, approve, fromNotification },
) {
  const db = getDatabase();
  const app = await db.one("SELECT * FROM vip_applications WHERE id = ?", [
    appId,
  ]);
  if (!app || app.status !== "pending") {
    return bot.answerCallbackQuery(query.id, "Not pending", true);
  }
  const user = await db.one("SELECT * FROM users WHERE id = ?", [app.user_id]);

  if (approve) {
    await db.exec("UPDATE users SET is_vip = 1 WHERE id = ?", [app.user_id]);
  }
  await db.exec(
    "UPDATE vip_applications SET status = ?, resolved_at = ?, resolved_by_telegram_id = ? WHERE id = ?",
    [
      approve ? "approved" : "declined",
      new Date().toISOString(),
      String(query.from.id),
      appId,
    ],
  );

  if (user) {
    try {
      await bot.sendMessage(
        user.telegram_id,
        await t(user.telegram_id, approve ? "vip.approved" : "vip.declined"),
        { parse_mode: "HTML" },
      );
    } catch (_) {
      /* ignore */
    }
  }

  bot.answerCallbackQuery(query.id, approve ? "Approved" : "Declined");

  if (fromNotification) {
    // Keep the notification in place, just stamp the outcome and drop buttons.
    const stamp = approve
      ? `✅ <b>Approved</b> by @${query.from.username || query.from.id}`
      : `❌ <b>Declined</b> by @${query.from.username || query.from.id}`;
    // query.message.text is plain (Telegram strips tags), so escape it before
    // re-sending as HTML alongside the stamp.
    const original = String(query.message.text || "⭐ VIP Application")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    try {
      await bot.editMessageText(
        `${original}\n\n${stamp}`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: [] },
        },
      );
    } catch (error) {
      logger.warn("ADMIN_SPECIAL", `VIP notice edit failed: ${error.message}`);
    }
    return;
  }

  await showVipApplications(bot, chatId, query);
}

function register(bot) {
  bot.on("callback_query", async (query) => {
    if (!query.data) return;
    if (!isAdmin(query.from.id)) return;

    const data = query.data;
    const chatId = query.message.chat.id;

    try {
      if (data === "admin:special_packages") {
        await showAdminSpecialMenu(bot, chatId, query);
        return;
      }
      if (data === "admin:sp_timed") {
        await showTimedPacks(bot, chatId, query);
        return;
      }
      if (data === "admin:sp_vip_apps") {
        await showVipApplications(bot, chatId, query);
        return;
      }
      if (data === "admin:sp_vip_users" || data.startsWith("users:vip:page:")) {
        const page = data.startsWith("users:vip:page:")
          ? parseInt(data.split(":").pop(), 10) || 1
          : 1;
        await showVipUsers(bot, chatId, query, page);
        return;
      }
      if (data === "admin:sp_add_timed") {
        setState(query.from.id, "WAITING_SP_TIMED_DURATION", {});
        await bot.sendMessage(
          chatId,
          `♾️ Send timed infinity duration\nFormat: 30m or 2h\n\n🔤 Example: ${getInputExample("free_trial_duration") || "2h"}`,
          cancelKeyboard("en", "admin:special_packages"),
        );
        bot.answerCallbackQuery(query.id);
        return;
      }
      if (data.startsWith("admin:sp_edit_timed:")) {
        const packageId = parseInt(data.split(":")[2], 10);
        const pkg = await settingsService.getPackageById(packageId);
        if (!pkg || pkg.package_type !== "timed_infinity") {
          return bot.answerCallbackQuery(query.id, "Pack not found", true);
        }
        setState(query.from.id, "WAITING_SP_TIMED_DURATION", {
          packageId,
          editing: true,
        });
        await bot.sendMessage(
          chatId,
          `✏️ Editing #${pkg.id} ${pkg.name}\n\n` +
            `Current: ${formatDurationLabel(pkg.duration_minutes)} | 🇺🇸 $${Number(pkg.price).toFixed(2)} | 🇪🇬 ${Number(pkg.price_egp).toFixed(2)}\n\n` +
            `Send new duration\nFormat: 30m or 2h\n\n🔤 Example: ${getInputExample("free_trial_duration") || "2h"}`,
          cancelKeyboard("en", "admin:special_packages"),
        );
        bot.answerCallbackQuery(query.id);
        return;
      }
      if (data.startsWith("admin:sp_del_timed:")) {
        const id = data.split(":")[2];
        await settingsService.deletePackage(id);
        bot.answerCallbackQuery(query.id, "Deleted");
        await showTimedPacks(bot, chatId, query);
        return;
      }
      if (data.startsWith("vip:approve:") || data.startsWith("vip:decline:")) {
        const parts = data.split(":");
        const approve = parts[1] === "approve";
        const appId = parseInt(parts[2], 10);
        const fromNotification = parts[3] === "n";
        await resolveVipApplication(bot, query, chatId, {
          appId,
          approve,
          fromNotification,
        });
        return;
      }
    } catch (error) {
      logger.error("ADMIN_SPECIAL", `callback error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("message", async (msg) => {
    if (!msg.text || !isAdmin(msg.from.id)) return;
    const telegramId = msg.from.id;
    const state = getState(telegramId);
    if (!state) return;

    try {
      if (state.step === "WAITING_SP_TIMED_DURATION") {
        const durationStr = msg.text.trim().toLowerCase();
        const match = durationStr.match(/^(\d+)([mh])$/);
        if (!match) {
          bot.sendMessage(msg.chat.id, "❌ Invalid format. Use: 30m or 2h");
          return;
        }
        const amount = parseInt(match[1], 10);
        const unit = match[2];
        const totalMinutes = unit === "h" ? amount * 60 : amount;
        if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) {
          bot.sendMessage(msg.chat.id, "❌ Duration must be greater than 0.");
          return;
        }
        setState(telegramId, "WAITING_SP_TIMED_USD", {
          ...(state.data || {}),
          durationMinutes: totalMinutes,
          durationLabel: durationStr,
        });
        bot.sendMessage(
          msg.chat.id,
          `🇺🇸 Send USD price for this timed pack\n\n🔤 Example: ${getInputExample("adjust_usd") || "10"}`,
          cancelKeyboard("en", "admin:special_packages"),
        );
        return;
      }

      if (state.step === "WAITING_SP_TIMED_USD") {
        const priceUsd = parseFloat(msg.text.trim());
        if (!Number.isFinite(priceUsd) || priceUsd < 0) {
          bot.sendMessage(msg.chat.id, "❌ Invalid USD price.");
          return;
        }
        setState(telegramId, "WAITING_SP_TIMED_EGP", {
          ...state.data,
          priceUsd,
        });
        bot.sendMessage(
          msg.chat.id,
          `🇪🇬 Send EGP price for this timed pack\n\n🔤 Example: ${getInputExample("adjust_egp") || "500"}`,
          cancelKeyboard("en", "admin:special_packages"),
        );
        return;
      }

      if (state.step === "WAITING_SP_TIMED_EGP") {
        const priceEgp = parseFloat(msg.text.trim());
        if (!Number.isFinite(priceEgp) || priceEgp < 0) {
          bot.sendMessage(msg.chat.id, "❌ Invalid EGP price.");
          return;
        }
        const {
          durationMinutes,
          durationLabel,
          priceUsd,
          packageId,
          editing,
        } = state.data || {};
        const name = `♾️ Infinity ${durationLabel || formatDurationLabel(durationMinutes)}`;
        if (editing && packageId) {
          await settingsService.updateTimedInfinityPackage(
            packageId,
            name,
            priceUsd,
            priceEgp,
            durationMinutes,
          );
          clearState(telegramId);
          bot.sendMessage(
            msg.chat.id,
            `✅ Updated timed pack #${packageId}: ${name}\n🇺🇸 $${Number(priceUsd).toFixed(2)} | 🇪🇬 ${Number(priceEgp).toFixed(2)}`,
            { parse_mode: "HTML", ...backButton("admin:sp_timed") },
          );
        } else {
          await settingsService.addPackage(name, 0, 0, priceUsd, priceEgp, {
            packageType: "timed_infinity",
            durationMinutes,
          });
          clearState(telegramId);
          bot.sendMessage(
            msg.chat.id,
            `✅ Added timed pack: ${name}\n🇺🇸 $${Number(priceUsd).toFixed(2)} | 🇪🇬 ${Number(priceEgp).toFixed(2)}`,
            { parse_mode: "HTML", ...backButton("admin:sp_timed") },
          );
        }
      }
    } catch (error) {
      logger.error("ADMIN_SPECIAL", `message state error: ${error.message}`);
      bot.sendMessage(msg.chat.id, "❌ Error");
      clearState(telegramId);
    }
  });
}

module.exports = {
  register,
  showAdminSpecialMenu,
};
