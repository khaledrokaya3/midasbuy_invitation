const userService = require("../../services/userService");
const { getDatabase } = require("../../database/db");
const { creditDeposit } = require("../../services/gearupIntegrationService");
const {
  getState,
  setState,
  clearState,
  isAdmin,
} = require("../../bot/middleware");
const {
  formatUsersList,
  formatDepositsList,
  formatDepositExport,
  formatFreeTrialUsageExport,
} = require("../../utils/formatter");
const {
  getUserTrialUsageHistory,
  getFreeTrialRunsByIds,
} = require("../../utils/freeTrial");
const {
  getInfiniteAccess,
  formatInfiniteDisplay,
} = require("../../utils/infiniteAccess");
const {
  applicationApprovalButtons,
  adminUsersMenu,
  adminViewUserPanel,
  backButton,
  cancelKeyboard,
} = require("../../utils/keyboards");
const { notifyAdmins } = require("../../utils/notifyAdmins");
const { t, tSync } = require("../../utils/i18n");
const notificationService = require("../../services/notificationService");
const { getInputExample } = require("../../utils/inputExamples");
const fs = require("fs");
const path = require("path");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");

function register(bot) {
  bot.on("callback_query", async (query) => {
    if (query.data !== "users:list") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const users = await userService.getAllUsers();
      const buffer = formatUsersList(users);
      await bot.sendDocument(
        query.from.id,
        buffer,
        {
          caption: "📄 Users List",
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [{ text: "⬅️ Back", callback_data: "back:users" }],
            ],
          },
        },
        { filename: "users_list.txt", contentType: "text/plain" },
      );
    } catch (error) {
      logger.error("ADMIN_USERS", `List users error: ${error.message}`);
      try {
        await bot.sendMessage(
          query.from.id,
          "❌ Failed to generate report. Check server logs.",
        );
      } catch (e) {
        /* ignore */
      }
      bot.answerCallbackQuery(query.id, "Error generating user list", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:add_free_links:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = query.data.split(":")[2];
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);

      if (!user) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      setState(query.from.id, "WAITING_FREE_LINKS_AMOUNT", {
        userId,
        telegramId: user.telegram_id,
        username: user.username,
      });

      const lang = "en";
      const promptMsg = `🎁 How many free links to add for @${user.username || user.telegram_id}?\n\n🔤 Example: ${getInputExample("free_links_count")}`;
      bot.sendMessage(
        query.from.id,
        promptMsg,
        cancelKeyboard(lang, "admin:cancel_input"),
      );
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Add free links prompt error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state && state.step === "WAITING_FREE_LINKS_AMOUNT") {
      try {
        const amount = parseInt(msg.text.trim());

        if (isNaN(amount) || amount <= 0) {
          bot.sendMessage(
            msg.from.id,
            "❌ Invalid amount. Enter a positive integer.",
          );
          return;
        }

        const { userId, telegramId, username } = state.data;
        const db = getDatabase();

        const existingPackage = await db.one(
          "SELECT * FROM user_packages WHERE user_id = ?",
          [userId],
        );

        if (existingPackage) {
          await db.exec(
            "UPDATE user_packages SET links_count = links_count + ?, remaining_links = remaining_links + ? WHERE user_id = ?",
            [amount, amount, userId],
          );
        } else {
          await db.exec(
            "INSERT INTO user_packages (user_id, links_count, remaining_links, purchased_at) VALUES (?, ?, ?, ?)",
            [userId, amount, amount, new Date().toISOString()],
          );
        }

        const newTotal = existingPackage
          ? existingPackage.remaining_links + amount
          : amount;

        await notificationService.notifyFreeLinksAdded(
          telegramId,
          amount,
          newTotal,
        );

        bot.sendMessage(
          msg.from.id,
          `✅ Added ${amount} free links to @${username || telegramId}. New total: ${newTotal}`,
          { parse_mode: "HTML", ...adminUsersMenu() },
        );
        clearState(msg.from.id);

        logger.info(
          "ADMIN_USERS",
          `Added ${amount} free links to user ${userId} (TG: ${telegramId})`,
        );
      } catch (error) {
        logger.error("ADMIN_USERS", `Add free links error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error adding free links");
        clearState(msg.from.id);
      }
    }
  });

  // ===== Remove Links =====
  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:remove_links:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = query.data.split(":")[2];
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);

      if (!user) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      const userPkg = await db.one(
        "SELECT remaining_links FROM user_packages WHERE user_id = ?",
        [userId],
      );
      const remaining = Number(userPkg?.remaining_links || 0);

      setState(query.from.id, "WAITING_REMOVE_LINKS_AMOUNT", {
        userId,
        telegramId: user.telegram_id,
        username: user.username,
      });

      bot.sendMessage(
        query.from.id,
        `❌ How many links to remove from @${user.username || user.telegram_id}?\n\n🔗 Current remaining: <b>${remaining}</b>\n🔤 Example: <code>5</code>`,
        {
          parse_mode: "HTML",
          ...cancelKeyboard("en", "admin:cancel_input"),
        },
      );
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Remove links prompt error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (!state || state.step !== "WAITING_REMOVE_LINKS_AMOUNT") return;
    if (!isAdmin(msg.from.id)) return;

    try {
      const amount = parseInt(String(msg.text || "").trim(), 10);

      if (isNaN(amount) || amount <= 0) {
        bot.sendMessage(
          msg.from.id,
          "❌ Invalid amount. Enter a positive integer.",
          cancelKeyboard("en", "admin:cancel_input"),
        );
        return;
      }

      const { userId, telegramId, username } = state.data;
      const db = getDatabase();

      const existingPackage = await db.one(
        "SELECT * FROM user_packages WHERE user_id = ?",
        [userId],
      );

      if (
        !existingPackage ||
        Number(existingPackage.remaining_links || 0) <= 0
      ) {
        bot.sendMessage(
          msg.from.id,
          `❌ @${username || telegramId} has no remaining links to remove.`,
          { parse_mode: "HTML", ...adminUsersMenu() },
        );
        clearState(msg.from.id);
        return;
      }

      const before = Number(existingPackage.remaining_links || 0);
      const removed = Math.min(amount, before);
      const after = before - removed;

      await db.exec(
        "UPDATE user_packages SET remaining_links = remaining_links - ?, links_count = CASE WHEN links_count >= ? THEN links_count - ? ELSE 0 END WHERE user_id = ?",
        [removed, removed, removed, userId],
      );

      bot.sendMessage(
        msg.from.id,
        `✅ Removed <b>${removed}</b> link(s) from @${username || telegramId}.\n🔗 Remaining: <b>${after}</b>`,
        { parse_mode: "HTML", ...adminUsersMenu() },
      );
      clearState(msg.from.id);

      logger.info(
        "ADMIN_USERS",
        `Removed ${removed} links from user ${userId} (TG: ${telegramId}); remaining=${after}`,
      );
    } catch (error) {
      logger.error("ADMIN_USERS", `Remove links error: ${error.message}`);
      bot.sendMessage(msg.from.id, "❌ Error removing links");
      clearState(msg.from.id);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:export_deposits:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = query.data.split(":")[2];
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);

      if (!user) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      const deposits = await db.all(
        "SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC",
        [userId],
      );

      if (deposits.length === 0) {
        bot.answerCallbackQuery(query.id, "No deposits found", true);
        return;
      }

      const content = formatDepositExport(deposits, user);
      const timestamp = Date.now();
      const tmpDir = process.env.TEMP_DIR || path.join(process.cwd(), "tmp");
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }
      const filePath = path.join(tmpDir, `deposits_${userId}_${timestamp}.txt`);
      fs.writeFileSync(filePath, content, "utf8");

      try {
        await bot.sendDocument(
          query.from.id,
          filePath,
          {
            caption: `📄 Deposit history for @${user.username || "N/A"}`,
            parse_mode: "HTML",
          },
          {
            filename: `deposits_${user.username || userId}.txt`,
            contentType: "text/plain",
          },
        );
      } finally {
        fs.unlink(filePath, () => {});
      }

      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_USERS", `Export deposits error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error exporting deposits", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:export_links_purchases:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = query.data.split(":")[2];
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);

      if (!user) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      const purchases = await db.all(
        "SELECT * FROM user_packages WHERE user_id = ? ORDER BY purchased_at DESC",
        [userId],
      );
      const linkUsages = await db.all(
        "SELECT * FROM link_usage WHERE user_id = ? ORDER BY created_at DESC",
        [userId],
      );

      let content = `LINKS & PURCHASES - @${user.username || "N/A"} (ID: ${user.telegram_id})\n`;
      content += `Generated: ${new Date().toISOString().replace("T", " ").replace("Z", "")}\n`;
      content += "=".repeat(60) + "\n\n";

      content += "PURCHASE RECORDS\n";
      content += "-".repeat(60) + "\n";
      if (purchases.length === 0) {
        content += "No purchases found.\n";
      } else {
        for (const p of purchases) {
          content += `#${p.id} | Links: ${p.links_count} | Remaining: ${p.remaining_links} | Purchased: ${p.purchased_at || "N/A"}\n`;
        }
      }

      content += "\nLINK USAGE RECORDS\n";
      content += "-".repeat(60) + "\n";
      if (linkUsages.length === 0) {
        content += "No link usage found.\n";
      } else {
        for (const lu of linkUsages) {
          const linkTruncated =
            lu.link.length > 40 ? lu.link.substring(0, 40) + "..." : lu.link;
          const statusIcon =
            lu.status === "done"
              ? "✅"
              : lu.status === "processing"
                ? "⚙️"
                : lu.status === "failed"
                  ? "❌"
                  : "🕦";
          content += `#${lu.id} | ${linkTruncated} | ${statusIcon} ${lu.status} | ${lu.created_at || "N/A"}\n`;
        }
      }

      const timestamp = Date.now();
      const tmpDir = process.env.TEMP_DIR || path.join(process.cwd(), "tmp");
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }
      const filePath = path.join(
        tmpDir,
        `links_purchases_${userId}_${timestamp}.txt`,
      );
      fs.writeFileSync(filePath, content, "utf8");

      try {
        await bot.sendDocument(
          query.from.id,
          filePath,
          {
            caption: `📄 Links & Purchases for @${user.username || "N/A"}`,
            parse_mode: "HTML",
          },
          {
            filename: `links_purchases_${user.username || userId}.txt`,
            contentType: "text/plain",
          },
        );
      } finally {
        fs.unlink(filePath, () => {});
      }

      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Export links & purchases error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error exporting links", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:export_free_trial:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = parseInt(query.data.split(":")[2], 10);
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);

      if (!user || !Number.isFinite(userId)) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      const rows = (await getUserTrialUsageHistory(userId)) || [];
      if (!rows.length) {
        bot.answerCallbackQuery(query.id, "No free trial usage found", true);
        return;
      }

      const runIds = rows
        .map((r) => Number(r.free_trial_run_id || 0))
        .filter((n) => n > 0);
      const runsById = await getFreeTrialRunsByIds(runIds);
      const content = formatFreeTrialUsageExport(rows, user, runsById);
      const timestamp = Date.now();
      const handle = user.username ? `@${user.username}` : `@user_${userId}`;
      const exportName = `Free_trial_${handle}_${timestamp}.txt`;
      const tmpDir = process.env.TEMP_DIR || path.join(process.cwd(), "tmp");
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }
      const filePath = path.join(tmpDir, exportName);
      fs.writeFileSync(filePath, content, "utf8");

      try {
        await bot.sendDocument(
          query.from.id,
          filePath,
          {
            caption: `📄 ${exportName}`,
            parse_mode: "HTML",
          },
          {
            filename: exportName,
            contentType: "text/plain",
          },
        );
      } finally {
        fs.unlink(filePath, () => {});
      }

      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Export free trial usage error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error exporting free trial", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:make_vip:")) return;
    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }
    try {
      const userId = parseInt(query.data.split(":")[2], 10);
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
      if (!user) {
        return bot.answerCallbackQuery(query.id, "User not found", true);
      }
      if (Number(user.is_vip || 0) === 1) {
        return bot.answerCallbackQuery(query.id, "Already VIP", true);
      }
      await db.exec("UPDATE users SET is_vip = 1 WHERE id = ?", [userId]);
      try {
        await bot.sendMessage(
          user.telegram_id,
          await t(user.telegram_id, "vip.approved"),
        );
      } catch (_) {
        /* ignore */
      }
      bot.answerCallbackQuery(query.id, "VIP enabled");
    } catch (error) {
      logger.error("ADMIN_USERS", `Make VIP error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:remove_vip:")) return;
    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }
    try {
      const userId = parseInt(query.data.split(":")[2], 10);
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
      if (!user) {
        return bot.answerCallbackQuery(query.id, "User not found", true);
      }
      if (Number(user.is_vip || 0) !== 1) {
        return bot.answerCallbackQuery(query.id, "Not a VIP", true);
      }
      await db.exec("UPDATE users SET is_vip = 0 WHERE id = ?", [userId]);
      try {
        await bot.sendMessage(
          user.telegram_id,
          await t(user.telegram_id, "vip.removed"),
        );
      } catch (_) {
        /* ignore */
      }
      bot.answerCallbackQuery(query.id, "VIP removed");
    } catch (error) {
      logger.error("ADMIN_USERS", `Remove VIP error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:vip_mark_paid:")) return;
    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }
    try {
      const userId = parseInt(query.data.split(":")[2], 10);
      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
      if (!user) {
        return bot.answerCallbackQuery(query.id, "User not found", true);
      }
      const unpaid = Number(user.vip_unpaid_links || 0);
      if (unpaid <= 0) {
        return bot.answerCallbackQuery(query.id, "No unpaid VIP links", true);
      }
      await db.exec(
        "UPDATE users SET vip_paid_links = vip_paid_links + vip_unpaid_links, vip_unpaid_links = 0 WHERE id = ?",
        [userId],
      );
      try {
        await bot.sendMessage(
          user.telegram_id,
          await t(user.telegram_id, "vip.links_marked_paid", {
            count: String(unpaid),
          }),
        );
      } catch (_) {
        /* ignore */
      }
      bot.answerCallbackQuery(query.id, `Marked ${unpaid} links paid`);
    } catch (error) {
      logger.error("ADMIN_USERS", `VIP mark paid error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:adjust_usd:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const userId = query.data.split(":")[2];
    setState(query.from.id, "WAITING_ADJUST_USD_BALANCE", { userId });
    const promptMsg = `🇺🇸 Send amount to adjust USD balance for user #${userId} (use - for deduction):\n\n🔤 Example: ${getInputExample("adjust_usd")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
    bot.answerCallbackQuery(query.id);
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state && state.step === "WAITING_ADJUST_USD_BALANCE") {
      try {
        const amount = parseFloat(msg.text.trim());
        if (isNaN(amount)) {
          bot.sendMessage(msg.from.id, "❌ Invalid amount");
          return;
        }

        const db = getDatabase();
        const user = await db.one(
          "SELECT telegram_id FROM users WHERE id = ?",
          [state.data.userId],
        );
        if (!user) {
          bot.sendMessage(msg.from.id, "❌ User not found");
          clearState(msg.from.id);
          return;
        }

        const adminId = msg.from.id;
        await userService.adjustBalanceUsd(
          user.telegram_id,
          amount,
          adminId,
          null,
        );
        const updated = await userService.getUserById(user.telegram_id);

        const newBalance = (updated.balance_usd || 0).toFixed(2);
        await notificationService.notifyBalanceChange(
          user.telegram_id,
          amount,
          updated.balance_usd || 0,
          "usd",
          null,
        );

        bot.sendMessage(
          msg.from.id,
          `✅ USD balance adjusted by <b>${amount.toFixed(2)}</b>. New USD balance: <b>$${newBalance}</b>`,
          { parse_mode: "HTML", ...adminUsersMenu() },
        );
        clearState(msg.from.id);
      } catch (error) {
        logger.error(
          "ADMIN_USERS",
          `Adjust USD balance error: ${error.message}`,
        );
        bot.sendMessage(msg.from.id, "❌ Error adjusting USD balance");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:adjust_egp:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const userId = query.data.split(":")[2];
    setState(query.from.id, "WAITING_ADJUST_EGP_BALANCE", { userId });
    const promptMsg = `🇪🇬 Send amount to adjust EGP balance for user #${userId} (use - for deduction):\n\n🔤 Example: ${getInputExample("adjust_egp")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
    bot.answerCallbackQuery(query.id);
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state && state.step === "WAITING_ADJUST_EGP_BALANCE") {
      try {
        const amount = parseFloat(msg.text.trim());
        if (isNaN(amount)) {
          bot.sendMessage(msg.from.id, "❌ Invalid amount");
          return;
        }

        const db = getDatabase();
        const user = await db.one(
          "SELECT telegram_id FROM users WHERE id = ?",
          [state.data.userId],
        );
        if (!user) {
          bot.sendMessage(msg.from.id, "❌ User not found");
          clearState(msg.from.id);
          return;
        }

        const adminId = msg.from.id;
        await userService.adjustBalanceEgp(
          user.telegram_id,
          amount,
          adminId,
          null,
        );
        const updated = await userService.getUserById(user.telegram_id);

        const newBalance = (updated.balance_egp || 0).toFixed(2);
        await notificationService.notifyBalanceChange(
          user.telegram_id,
          amount,
          updated.balance_egp || 0,
          "egp",
          null,
        );

        bot.sendMessage(
          msg.from.id,
          `✅ EGP balance adjusted by <b>${amount.toFixed(2)}</b>. New EGP balance: <b>${newBalance} EGP</b>`,
          { parse_mode: "HTML", ...adminUsersMenu() },
        );
        clearState(msg.from.id);
      } catch (error) {
        logger.error(
          "ADMIN_USERS",
          `Adjust EGP balance error: ${error.message}`,
        );
        bot.sendMessage(msg.from.id, "❌ Error adjusting EGP balance");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:block:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = query.data.split(":")[2];
      const db = getDatabase();
      const user = await db.one("SELECT telegram_id FROM users WHERE id = ?", [
        userId,
      ]);
      if (!user) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      await userService.blockUser(user.telegram_id);

      await notificationService.notifyUserBlocked(user.telegram_id);

      bot.answerCallbackQuery(query.id, {
        text: `✅ User ${user.telegram_id} blocked`,
        show_alert: true,
      });
    } catch (error) {
      logger.error("ADMIN_USERS", `Block from view error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("users:unblock:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = query.data.split(":")[2];
      const db = getDatabase();
      const user = await db.one("SELECT telegram_id FROM users WHERE id = ?", [
        userId,
      ]);
      if (!user) {
        bot.answerCallbackQuery(query.id, "User not found", true);
        return;
      }

      await userService.unblockUser(user.telegram_id);
      bot.answerCallbackQuery(query.id, {
        text: `✅ User ${user.telegram_id} unblocked`,
        show_alert: true,
      });
    } catch (error) {
      logger.error("ADMIN_USERS", `Unblock from view error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("deposit:admin_confirm:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const depositId = query.data.split(":")[2];
      const db = getDatabase();
      const deposit = await db.one("SELECT * FROM deposits WHERE id = ?", [
        depositId,
      ]);

      if (!deposit) {
        bot.answerCallbackQuery(query.id, "Deposit not found", true);
        return;
      }

      if (deposit.status !== "pending_review" && deposit.status !== "pending") {
        bot.answerCallbackQuery(query.id, "Deposit already processed", true);
        return;
      }

      const completed = await creditDeposit(depositId, {
        finalStatus: "paid",
        adminId: query.from.id,
        adminNote: "admin_confirmed",
        txId: deposit.tx_id || "admin_confirmed",
      });
      if (completed.skipped) {
        bot.answerCallbackQuery(query.id, "Deposit already processed", true);
        return;
      }
      const completedAmount = Number(completed.amount || 0);
      const completedCurrency = completed.currency || "USD";
      await replaceMessage(bot, {
        chatId: query.from.id,
        messageId: query.message.message_id,
        text: `✅ Deposit #${depositId} confirmed! <b>${completedAmount.toFixed(2)} ${completedCurrency}</b> added to user balance.`,
        options: { parse_mode: "HTML" },
      });
      if (completed.user) {
        await notificationService.notifyDepositConfirmed(
          completed.user.telegram_id,
          completedAmount,
          completedCurrency.toLowerCase(),
        );
      }
      bot.answerCallbackQuery(query.id);
      return;

      const user = await db.one("SELECT telegram_id FROM users WHERE id = ?", [
        deposit.user_id,
      ]);

      const egpDepositAmount = deposit.egp_amount || deposit.amount;
      if (deposit.currency === "egp") {
        const userBefore = await db.one(
          "SELECT balance_usd, balance_egp FROM users WHERE id = ?",
          [deposit.user_id],
        );
        const balUsdBefore = userBefore ? userBefore.balance_usd || 0 : 0;
        const balEgpBefore = userBefore ? userBefore.balance_egp || 0 : 0;

        await db.exec(
          "UPDATE users SET balance_egp = balance_egp + ? WHERE id = ?",
          [egpDepositAmount, deposit.user_id],
        );

        const userAfter = await db.one(
          "SELECT balance_usd, balance_egp FROM users WHERE id = ?",
          [deposit.user_id],
        );
        const balUsdAfter = userAfter ? userAfter.balance_usd || 0 : 0;
        const balEgpAfter = userAfter ? userAfter.balance_egp || 0 : 0;

        await db.exec(
          "INSERT INTO balance_history (user_id, action_type, action_id, amount_usd, amount_egp, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, admin_id, admin_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            deposit.user_id,
            "admin_deposit",
            String(deposit.id),
            0,
            egpDepositAmount,
            balUsdBefore,
            balUsdAfter,
            balEgpBefore,
            balEgpAfter,
            query.from.id,
            "admin_confirmed",
            new Date().toISOString(),
          ],
        );
      } else {
        const userBefore = await db.one(
          "SELECT balance_usd, balance_egp FROM users WHERE id = ?",
          [deposit.user_id],
        );
        const balUsdBefore = userBefore ? userBefore.balance_usd || 0 : 0;
        const balEgpBefore = userBefore ? userBefore.balance_egp || 0 : 0;

        await db.exec(
          "UPDATE users SET balance_usd = balance_usd + ? WHERE id = ?",
          [deposit.amount, deposit.user_id],
        );
        await db.exec("UPDATE users SET balance = balance + ? WHERE id = ?", [
          deposit.amount,
          deposit.user_id,
        ]);

        const userAfter = await db.one(
          "SELECT balance_usd, balance_egp FROM users WHERE id = ?",
          [deposit.user_id],
        );
        const balUsdAfter = userAfter ? userAfter.balance_usd || 0 : 0;
        const balEgpAfter = userAfter ? userAfter.balance_egp || 0 : 0;

        await db.exec(
          "INSERT INTO balance_history (user_id, action_type, action_id, amount_usd, amount_egp, balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, admin_id, admin_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            deposit.user_id,
            "admin_deposit",
            String(deposit.id),
            deposit.amount,
            0,
            balUsdBefore,
            balUsdAfter,
            balEgpBefore,
            balEgpAfter,
            query.from.id,
            "admin_confirmed",
            new Date().toISOString(),
          ],
        );
      }

      const displayAmount =
        deposit.currency === "egp"
          ? (deposit.egp_amount || deposit.amount).toFixed(2)
          : deposit.amount.toFixed(2);
      const displayCurrency = deposit.currency.toUpperCase();

      await db.exec(
        "UPDATE deposits SET status = ? WHERE id = ? AND status = ?",
        ["paid", depositId, "processing_confirm"],
      );

      await replaceMessage(bot, {
        chatId: query.from.id,
        messageId: query.message.message_id,
        text: `✅ Deposit #${depositId} confirmed! <b>${displayAmount} ${displayCurrency}</b> added to user balance.`,
        options: { parse_mode: "HTML" },
      });

      if (user) {
        const currencyLabel = deposit.currency === "egp" ? "EGP" : "USD";
        await notificationService.notifyDepositConfirmed(
          user.telegram_id,
          deposit.currency === "egp"
            ? deposit.egp_amount || deposit.amount
            : deposit.amount,
          deposit.currency === "egp" ? "egp" : "usd",
        );
      }

      logger.info("ADMIN_USERS", `Admin confirmed deposit ${depositId}`);
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Admin confirm deposit error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error confirming deposit", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("deposit:admin_reject:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const depositId = query.data.split(":")[2];
      const db = getDatabase();

      const deposit = await db.one(
        "SELECT user_id FROM deposits WHERE id = ? AND status IN ('pending_review', 'pending')",
        [depositId],
      );
      if (!deposit) {
        bot.answerCallbackQuery(query.id, "Deposit already processed", true);
        return;
      }

      const rejectResult = await db.exec(
        "UPDATE deposits SET status = ? WHERE id = ? AND status IN ('pending_review', 'pending')",
        ["rejected", depositId],
      );
      if (!rejectResult.changes) {
        bot.answerCallbackQuery(query.id, "Deposit already processed", true);
        return;
      }

      const user = await db.one("SELECT telegram_id FROM users WHERE id = ?", [
        deposit.user_id,
      ]);

      await replaceMessage(bot, {
        chatId: query.from.id,
        messageId: query.message.message_id,
        text: `❌ Deposit #${depositId} rejected.`,
      });

      if (user) {
        await notificationService.notifyDepositRejected(user.telegram_id);
      }

      logger.info("ADMIN_USERS", `Admin rejected deposit ${depositId}`);
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Admin reject deposit error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error rejecting deposit", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "users:applications") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const apps = await userService.getAllApplications();
      if (apps.length === 0) {
        bot.sendMessage(query.from.id, "No pending applications.");
        return;
      }

      const referralService = require("../../services/referralService");
      for (const app of apps) {
        let text = `📋 Application #${app.id}\nTelegram ID: <code>${app.telegram_id}</code>\nCreated: ${app.created_at}`;
        try {
          const invite = await referralService.getInvitationForUser(
            app.telegram_id,
          );
          if (invite) {
            text +=
              `\n🎁 Invitation: <b>${invite.inviter_name || invite.inviter_username || "N/A"}</b>` +
              ` (@${invite.inviter_username || "N/A"})` +
              ` code <code>${invite.inviter_code || "—"}</code>`;
          }
        } catch (e) {
          /* ignore enrichment errors */
        }
        bot.sendMessage(query.from.id, text, {
          parse_mode: "HTML",
          ...applicationApprovalButtons(app.telegram_id),
        });
      }
    } catch (error) {
      logger.error("ADMIN_USERS", `Applications list error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error fetching applications", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("app:approve:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }
    const telegramId = query.data.split(":")[2];
    console.log("Approving application for Telegram ID:", query.data);
    try {
      const db = getDatabase();
      const app = await db.one(
        "SELECT telegram_id FROM applications WHERE telegram_id = ?",
        [telegramId],
      );
      if (!app) {
        bot.answerCallbackQuery(query.id, "Application not found", true);
        return;
      }

      await userService.approveUser(app.telegram_id);
      await db.exec(
        "UPDATE applications SET status = ? WHERE telegram_id = ?",
        ["approved", telegramId],
      );

      try {
        const referralService = require("../../services/referralService");
        const activation = await referralService.activateInvitationOnApprove(
          app.telegram_id,
          bot,
        );
        if (activation.ok && !activation.already) {
          logger.info(
            "ADMIN_USERS",
            `Invitation activated for ${app.telegram_id}`,
          );
        }
      } catch (refErr) {
        logger.error(
          "ADMIN_USERS",
          `Invitation activate error: ${refErr.message}`,
        );
      }

      await replaceMessage(bot, {
        chatId: query.from.id,
        messageId: query.message.message_id,
        text: "✅ User approved!",
      });

      try {
        const userRow = await db.one(
          "SELECT language, auto_uc_collect FROM users WHERE telegram_id = ?",
          [telegramId],
        );
        const { userReplyKeyboardFor } = require("../../utils/keyboards");
        await notificationService.notifyUserApproved(app.telegram_id);
        const approvedMsg = await t(app.telegram_id, "application_approved");
        bot.sendMessage(app.telegram_id, approvedMsg, {
          parse_mode: "HTML",
          ...userReplyKeyboardFor(userRow || { language: "en", auto_uc_collect: 0 }),
        });
      } catch (e) {
        /* user might not exist */
      }

      logger.info("ADMIN_USERS", `Approved application for ${app.telegram_id}`);
    } catch (error) {
      logger.error("ADMIN_USERS", `Approve app error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error approving application", true);
    }
  });

  bot.on("callback_query", async (query) => {
    if (!query.data.startsWith("app:decline:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const telegramId = query.data.split(":")[2];
      const db = getDatabase();

      const app = await db.one(
        "SELECT telegram_id FROM applications WHERE telegram_id = ?",
        [telegramId],
      );
      if (!app) {
        bot.answerCallbackQuery(query.id, "Application not found", true);
        return;
      }

      await userService.blockUser(app.telegram_id);
      await db.exec(
        "UPDATE applications SET status = ? WHERE telegram_id = ?",
        ["declined", telegramId],
      );

      try {
        const referralService = require("../../services/referralService");
        await referralService.invalidateInvitationOnDecline(app.telegram_id);
      } catch (refErr) {
        logger.error(
          "ADMIN_USERS",
          `Invitation invalidate error: ${refErr.message}`,
        );
      }

      await replaceMessage(bot, {
        chatId: query.from.id,
        messageId: query.message.message_id,
        text: "❌ User declined!",
      });

      try {
        const declineMsg = await t(app.telegram_id, "application_declined");
        bot.sendMessage(app.telegram_id, declineMsg, { parse_mode: "HTML" });
      } catch (e) {
        /* user might not exist */
      }

      logger.info("ADMIN_USERS", `Declined application for ${app.telegram_id}`);
    } catch (error) {
      logger.error("ADMIN_USERS", `Decline app error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error declining application", true);
    }
  });

  // ===== Infinite Links =====
  bot.on("callback_query", async (query) => {
    if (query.data !== "users:infinite_links") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      setState(query.from.id, "WAITING_INFINITE_LINKS_USER_ID");
      await bot.sendMessage(
        query.from.id,
        "♾️ <b>Infinite Links</b>\n\nSend the user's <b>Telegram ID</b> or <b>DB user ID</b> to grant infinite links:\n\n🔤 Examples:\n• Telegram ID: <code>123456789</code>\n• DB ID: <code>42</code>",
        {
          parse_mode: "HTML",
          ...cancelKeyboard("en", "admin:cancel_input"),
        },
      );
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Infinite links prompt error: ${error.message}`,
      );
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (!state || state.step !== "WAITING_INFINITE_LINKS_USER_ID") return;
    if (!isAdmin(msg.from.id)) return;

    try {
      const raw = String(msg.text || "").trim();
      if (!raw) {
        await bot.sendMessage(
          msg.from.id,
          "❌ Please enter a Telegram ID or DB user ID, or tap Cancel.",
          cancelKeyboard("en", "admin:cancel_input"),
        );
        return;
      }

      const db = getDatabase();
      let user = await db.one("SELECT * FROM users WHERE telegram_id = ?", [
        raw,
      ]);
      if (!user && /^\d+$/.test(raw)) {
        user = await db.one("SELECT * FROM users WHERE id = ?", [
          parseInt(raw, 10),
        ]);
      }
      if (!user) {
        await bot.sendMessage(
          msg.from.id,
          `❌ No user found for <code>${raw}</code>. Try again or tap Cancel.`,
          {
            parse_mode: "HTML",
            ...cancelKeyboard("en", "admin:cancel_input"),
          },
        );
        return;
      }

      const userId = user.id;
      const userPkg = await db.one(
        "SELECT remaining_links FROM user_packages WHERE user_id = ?",
        [userId],
      );
      const remaining = userPkg?.remaining_links ?? 0;
      const alreadyInfinite = Number(user.infinite_links || 0) === 1;

      setState(msg.from.id, "WAITING_INFINITE_LINKS_CONFIRM", { userId });

      if (alreadyInfinite) {
        const toggleText =
          `♾️ <b>Infinite Links already active</b>\n\n` +
          `👤 Username: @${user.username || "N/A"}\n` +
          `🆔 User ID: <code>${user.id}</code>\n` +
          `📱 Telegram ID: <code>${user.telegram_id}</code>\n` +
          `🔗 Remaining links: <b>${remaining}</b>\n\n` +
          `This user already has infinite links.\n` +
          `Do you want to <b>deactivate</b> it, or cancel?`;

        await bot.sendMessage(msg.from.id, toggleText, {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "🛑 Deactivate",
                  callback_data: `users:infinite_links:deactivate:${userId}`,
                },
                {
                  text: "❌ Cancel",
                  callback_data: "users:infinite_links:cancel",
                },
              ],
            ],
          },
        });
        return;
      }

      const confirmText =
        `♾️ <b>Confirm Infinite Links</b>\n\n` +
        `👤 Username: @${user.username || "N/A"}\n` +
        `🆔 User ID: <code>${user.id}</code>\n` +
        `📱 Telegram ID: <code>${user.telegram_id}</code>\n` +
        `🔗 Remaining links: <b>${remaining}</b>\n\n` +
        `Confirm add infinite links?`;

      await bot.sendMessage(msg.from.id, confirmText, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "✅ Confirm",
                callback_data: `users:infinite_links:confirm:${userId}`,
              },
              {
                text: "❌ Cancel",
                callback_data: "users:infinite_links:cancel",
              },
            ],
          ],
        },
      });
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Infinite links user lookup error: ${error.message}`,
      );
      await bot.sendMessage(msg.from.id, "❌ Error looking up user");
      clearState(msg.from.id);
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data === "users:infinite_links:cancel") {
      if (!isAdmin(query.from.id)) {
        return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
      }
      clearState(query.from.id);
      try {
        await bot.editMessageText("❌ Infinite links cancelled.", {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          ...adminUsersMenu(),
        });
      } catch (e) {
        await bot.sendMessage(query.from.id, "❌ Infinite links cancelled.", {
          ...adminUsersMenu(),
        });
      }
      return bot.answerCallbackQuery(query.id, "Cancelled");
    }

    if (query.data.startsWith("users:infinite_links:deactivate:")) {
      if (!isAdmin(query.from.id)) {
        return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
      }

      try {
        const userId = parseInt(query.data.split(":")[3], 10);
        const state = getState(query.from.id);
        if (
          !state ||
          state.step !== "WAITING_INFINITE_LINKS_CONFIRM" ||
          Number(state.data?.userId) !== userId
        ) {
          clearState(query.from.id);
          return bot.answerCallbackQuery(
            query.id,
            "Session expired. Start again.",
            true,
          );
        }

        const db = getDatabase();
        const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
        if (!user) {
          clearState(query.from.id);
          return bot.answerCallbackQuery(query.id, "User not found", true);
        }

        await db.exec("UPDATE users SET infinite_links = 0 WHERE id = ?", [
          userId,
        ]);
        clearState(query.from.id);

        const doneText =
          `🛑 <b>Infinite links deactivated</b>\n\n` +
          `👤 @${user.username || "N/A"}\n` +
          `🆔 User ID: <code>${user.id}</code>\n` +
          `📱 Telegram ID: <code>${user.telegram_id}</code>`;

        try {
          await bot.editMessageText(doneText, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: "HTML",
            ...adminUsersMenu(),
          });
        } catch (e) {
          await bot.sendMessage(query.from.id, doneText, {
            parse_mode: "HTML",
            ...adminUsersMenu(),
          });
        }

        bot.answerCallbackQuery(query.id, "Infinite links deactivated");
        logger.info(
          "ADMIN_USERS",
          `Disabled infinite_links for user #${userId} (TG: ${user.telegram_id}) by admin ${query.from.id}`,
        );
      } catch (error) {
        logger.error(
          "ADMIN_USERS",
          `Infinite links deactivate error: ${error.message}`,
        );
        clearState(query.from.id);
        bot.answerCallbackQuery(query.id, "Error", true);
      }
      return;
    }

    if (!query.data.startsWith("users:infinite_links:confirm:")) return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const userId = parseInt(query.data.split(":")[3], 10);
      const state = getState(query.from.id);
      if (
        !state ||
        state.step !== "WAITING_INFINITE_LINKS_CONFIRM" ||
        Number(state.data?.userId) !== userId
      ) {
        clearState(query.from.id);
        return bot.answerCallbackQuery(
          query.id,
          "Session expired. Start again.",
          true,
        );
      }

      const db = getDatabase();
      const user = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
      if (!user) {
        clearState(query.from.id);
        return bot.answerCallbackQuery(query.id, "User not found", true);
      }

      await db.exec("UPDATE users SET infinite_links = 1 WHERE id = ?", [
        userId,
      ]);
      clearState(query.from.id);

      const doneText =
        `✅ <b>Infinite links enabled</b>\n\n` +
        `👤 @${user.username || "N/A"}\n` +
        `🆔 User ID: <code>${user.id}</code>\n` +
        `📱 Telegram ID: <code>${user.telegram_id}</code>`;

      try {
        await bot.editMessageText(doneText, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: "HTML",
          ...adminUsersMenu(),
        });
      } catch (e) {
        await bot.sendMessage(query.from.id, doneText, {
          parse_mode: "HTML",
          ...adminUsersMenu(),
        });
      }

      bot.answerCallbackQuery(query.id, "Infinite links enabled");
      logger.info(
        "ADMIN_USERS",
        `Enabled infinite_links for user #${userId} (TG: ${user.telegram_id}) by admin ${query.from.id}`,
      );
    } catch (error) {
      logger.error(
        "ADMIN_USERS",
        `Infinite links confirm error: ${error.message}`,
      );
      clearState(query.from.id);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  // ===== Search User (by Telegram ID or DB ID) =====
  bot.on("callback_query", async (query) => {
    if (query.data !== "users:search") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      setState(query.from.id, "WAITING_SEARCH_USER_ID");
      await bot.sendMessage(
        query.from.id,
        "👀 <b>Search User</b>\n\nSend the user's <b>Telegram ID</b> or <b>DB user ID</b>:\n\n🔤 Examples:\n• Telegram ID: <code>123456789</code>\n• DB ID: <code>42</code>",
        {
          parse_mode: "HTML",
          ...cancelKeyboard("en", "admin:cancel_input"),
        },
      );
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_USERS", `Search user prompt error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (!state || state.step !== "WAITING_SEARCH_USER_ID") return;
    if (!isAdmin(msg.from.id)) return;

    try {
      const raw = String(msg.text || "").trim();
      if (!raw) {
        await bot.sendMessage(
          msg.from.id,
          "❌ Please enter a Telegram ID or DB user ID, or tap Cancel.",
          cancelKeyboard("en", "admin:cancel_input"),
        );
        return;
      }

      const db = getDatabase();
      // Prefer telegram_id match first (string), then internal DB id
      let user = await db.one("SELECT * FROM users WHERE telegram_id = ?", [
        raw,
      ]);
      if (!user && /^\d+$/.test(raw)) {
        user = await db.one("SELECT * FROM users WHERE id = ?", [
          parseInt(raw, 10),
        ]);
      }

      if (!user) {
        await bot.sendMessage(
          msg.from.id,
          `❌ No user found for <code>${raw}</code>. Try again or tap Cancel.`,
          {
            parse_mode: "HTML",
            ...cancelKeyboard("en", "admin:cancel_input"),
          },
        );
        return;
      }

      clearState(msg.from.id);

      const userPackage = await db.one(
        "SELECT * FROM user_packages WHERE user_id = ?",
        [user.id],
      );
      const depositCount = await db.one(
        "SELECT COUNT(*) as count FROM deposits WHERE user_id = ?",
        [user.id],
      );
      const totalUsdDeposits = await db.one(
        "SELECT COALESCE(SUM(amount), 0) as total FROM deposits WHERE user_id = ? AND currency = 'usd' AND status = 'paid'",
        [user.id],
      );
      const totalEgpDeposits = await db.one(
        "SELECT COALESCE(SUM(egp_amount), 0) as total FROM deposits WHERE user_id = ? AND currency = 'egp' AND status = 'paid'",
        [user.id],
      );

      let detailMsg = `👀 <b>User Detail</b>\n\n`;
      detailMsg += `👤 Name: ${user.full_name || "N/A"}\n`;
      detailMsg += `📎 Username: @${user.username || "N/A"}\n`;
      detailMsg += `🆔 Telegram ID: <code>${user.telegram_id}</code>\n`;
      detailMsg += `🆔 DB ID: ${user.id}\n`;
      detailMsg += `📊 Status: ${user.approved === 1 ? "✅ Approved" : user.approved === 2 ? "🛑 Blocked" : "🕦 Pending"}\n`;
      detailMsg += `🇺🇸 USD: $${(user.balance_usd || 0).toFixed(2)}\n`;
      detailMsg += `🇪🇬 EGP: ${(user.balance_egp || 0).toFixed(2)}\n`;
      detailMsg += `📦 Total Links: ${userPackage?.links_count || 0}\n`;
      detailMsg += `✅ Used Links: ${userPackage ? userPackage.links_count - userPackage.remaining_links : 0}\n`;
      const access = getInfiniteAccess(user);
      detailMsg += `🔗 Remaining Links: ${
        formatInfiniteDisplay(access) || userPackage?.remaining_links || 0
      }\n`;
      detailMsg += `⭐ VIP: ${access.vip ? "Yes" : "No"}\n`;
      detailMsg += `💳 VIP Unpaid Links: ${Number(user.vip_unpaid_links || 0)}\n`;
      detailMsg += `✅ VIP Paid Links: ${Number(user.vip_paid_links || 0)}\n`;
      detailMsg += `💵 Deposits: ${depositCount?.count || 0} (${totalUsdDeposits?.total || 0} USD, ${totalEgpDeposits?.total || 0} EGP)\n`;
      detailMsg += `🕦 Joined: ${user.created_at}`;

      await bot.sendMessage(msg.from.id, detailMsg, {
        parse_mode: "HTML",
        ...adminViewUserPanel(user.id),
      });
    } catch (error) {
      logger.error("ADMIN_USERS", `Search user lookup error: ${error.message}`);
      await bot.sendMessage(msg.from.id, "❌ Error looking up user");
      clearState(msg.from.id);
    }
  });
}

module.exports = { register };
