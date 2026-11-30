const accountService = require("../../services/accountService");
const browserPoolService = require("../../services/browserPoolService");
const { getDatabase } = require("../../database/db");
const {
  getState,
  setState,
  clearState,
  isAdmin,
} = require("../../bot/middleware");
const { formatAccountsList } = require("../../utils/formatter");
const {
  adminAccountsMenu,
  backButton,
  cancelKeyboard,
} = require("../../utils/keyboards");
const { getInputExample } = require("../../utils/inputExamples");
const { runInBackground } = require("../../utils/telegramMessages");
const logger = require("../../utils/logger");
const axios = require("axios");

async function register(bot) {
  bot.on("callback_query", async (query) => {
    if (query.data !== "accounts:add_prompt") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    setState(query.from.id, "WAITING_ADD_ACCOUNTS");
    const promptMsg = `Send account(s) — single message EMAIL:PASSWORD or upload .txt file\n\n🔤 Example: ${getInputExample("account_credentials")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state.step === "WAITING_ADD_ACCOUNTS") {
      try {
        let accountLines = [];

        if (msg.document) {
          const fileId = msg.document.file_id;
          const file = await bot.getFile(fileId);
          const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
          const response = await axios.get(fileUrl, { responseType: "text" });
          accountLines = response.data
            .split("\n")
            .filter((line) => line.trim());
        } else if (msg.text) {
          accountLines = msg.text.split("\n").filter((line) => line.trim());
        } else {
          bot.sendMessage(msg.from.id, "❌ Invalid input. Send text or file.");
          return;
        }

        const result = await accountService.addBulkAccounts(accountLines);
        bot.sendMessage(
          msg.from.id,
          `✅ Added: ${result.added}\n❌ Skipped (duplicate): ${result.skipped}`,
          adminAccountsMenu(),
        );
        clearState(msg.from.id);
        runInBackground("onAccountsAdded", () =>
          browserPoolService.onAccountsAdded(),
        );
      } catch (error) {
        logger.error("ADMIN_ACCOUNTS", `Add accounts error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error adding accounts");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "accounts:edit_prompt") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    setState(query.from.id, "WAITING_EDIT_ACCOUNT_EMAIL");
    const promptMsg = `Send email of account to edit:\n\n🔤 Example: ${getInputExample("email")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state.step === "WAITING_EDIT_ACCOUNT_EMAIL") {
      try {
        const email = String(msg.text || "").trim();
        if (!email) {
          bot.sendMessage(
            msg.from.id,
            "❌ Send the account email.",
            cancelKeyboard("en", "admin:cancel_input"),
          );
          return;
        }
        const db = getDatabase();
        const account = await db.one(
          "SELECT id, email, status FROM accounts WHERE email = ?",
          [email],
        );
        if (!account) {
          bot.sendMessage(
            msg.from.id,
            `❌ Account <code>${email}</code> not found. Try again.`,
            {
              parse_mode: "HTML",
              ...cancelKeyboard("en", "admin:cancel_input"),
            },
          );
          return;
        }
        setState(msg.from.id, "WAITING_EDIT_ACCOUNT_PASSWORD", {
          email: account.email,
        });
        const promptMsg =
          `Account found: <code>${account.email}</code> (status: <b>${account.status}</b>)\n\n` +
          `Now send the <b>new password only</b>:\n\n` +
          `🔤 Example: MyNewPass123`;
        bot.sendMessage(msg.from.id, promptMsg, {
          parse_mode: "HTML",
          ...cancelKeyboard("en", "admin:cancel_input"),
        });
      } catch (error) {
        logger.error(
          "ADMIN_ACCOUNTS",
          `Edit account email step error: ${error.message}`,
        );
        bot.sendMessage(msg.from.id, "❌ Error looking up account");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state.step === "WAITING_EDIT_ACCOUNT_PASSWORD") {
      try {
        const newPassword = String(msg.text || "").trim();
        if (!newPassword) {
          bot.sendMessage(
            msg.from.id,
            "❌ Send the new password only.",
            cancelKeyboard("en", "admin:cancel_input"),
          );
          return;
        }
        if (newPassword.includes("@") && newPassword.includes(":")) {
          bot.sendMessage(
            msg.from.id,
            "❌ Send the <b>password only</b> (not EMAIL:PASSWORD).",
            {
              parse_mode: "HTML",
              ...cancelKeyboard("en", "admin:cancel_input"),
            },
          );
          return;
        }

        const email = state.data.email;
        const updated = await accountService.updateAccount(email, newPassword);
        if (!updated) {
          bot.sendMessage(
            msg.from.id,
            `❌ Account <code>${email}</code> not found.`,
            { parse_mode: "HTML", ...adminAccountsMenu() },
          );
          clearState(msg.from.id);
          return;
        }
        bot.sendMessage(
          msg.from.id,
          `✅ Account <code>${email}</code> updated.\n` +
            `• Password changed\n` +
            `• If it was need_review → set active\n` +
            `• Session token cleared (will relogin)`,
          { parse_mode: "HTML", ...adminAccountsMenu() },
        );
        clearState(msg.from.id);
        runInBackground("onAccountsAdded", () =>
          browserPoolService.onAccountsAdded(),
        );
      } catch (error) {
        logger.error("ADMIN_ACCOUNTS", `Edit account error: ${error.message}`);
        bot.sendMessage(msg.from.id, "❌ Error updating account");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "accounts:delete_prompt") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    setState(query.from.id, "WAITING_DELETE_ACCOUNT_EMAIL");
    const promptMsg = `Send email of account to delete:\n\n🔤 Example: ${getInputExample("email")}`;
    bot.sendMessage(
      query.from.id,
      promptMsg,
      cancelKeyboard("en", "admin:cancel_input"),
    );
  });

  bot.on("message", async (msg) => {
    const state = getState(msg.from.id);
    if (state.step === "WAITING_DELETE_ACCOUNT_EMAIL") {
      try {
        const email = msg.text.trim();
        const { deleted, accountId } = await accountService.deleteAccount(email);
        if (deleted && accountId != null) {
          await browserPoolService.onAccountDeleted(accountId);
        }
        bot.sendMessage(
          msg.from.id,
          deleted
            ? `✅ Account <code>${email}</code> deleted!`
            : `⚠️ Account <code>${email}</code> not found.`,
          { parse_mode: "HTML", ...adminAccountsMenu() },
        );
        clearState(msg.from.id);
      } catch (error) {
        logger.error(
          "ADMIN_ACCOUNTS",
          `Delete account error: ${error.message}`,
        );
        bot.sendMessage(msg.from.id, "❌ Error deleting account");
        clearState(msg.from.id);
      }
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "accounts:need_review") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const db = getDatabase();
      const needReviewAccounts = await db.all(
        "SELECT email, login_fail_count FROM accounts WHERE status = 'need_review' ORDER BY id ASC",
      );

      if (needReviewAccounts.length === 0) {
        bot.sendMessage(
          query.from.id,
          "✅ No accounts need review.",
          adminAccountsMenu(),
        );
      } else {
        let message = `⚠️ <b>Accounts Need Review (${needReviewAccounts.length})</b>\n\n`;
        for (const acct of needReviewAccounts) {
          message += `• <code>${acct.email}</code>\n`;
        }
        message +=
          "\nUpdate their credentials via ✏️ Edit Account to restore them.";
        bot.sendMessage(query.from.id, message, {
          parse_mode: "HTML",
          ...adminAccountsMenu(),
        });
      }

      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error(
        "ADMIN_ACCOUNTS",
        `Need review list error: ${error.message}`,
      );
      bot.answerCallbackQuery(
        query.id,
        "Error loading need review accounts",
        true,
      );
    }
  });

  bot.on("callback_query", async (query) => {
    if (query.data !== "accounts:list") return;

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    try {
      const accounts = await accountService.getAllAccounts();
      const buffer = formatAccountsList(accounts);
      await bot.sendDocument(
        query.from.id,
        buffer,
        {
          caption: "📄 Accounts List" + new Date().getTime(),
          parse_mode: "HTML",
        },
        {
          filename: `accounts_list${new Date().getTime()}.txt`,
          contentType: "text/plain",
        },
      );
    } catch (error) {
      logger.error("ADMIN_ACCOUNTS", `List accounts error: ${error.message}`);
      try {
        await bot.sendMessage(
          query.from.id,
          "❌ Failed to generate report. Check server logs.",
        );
      } catch (e) {
        /* ignore */
      }
      bot.answerCallbackQuery(query.id, "Error generating account list", true);
    }
  });
}

module.exports = { register };
