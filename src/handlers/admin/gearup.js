const gearupService = require("../../services/gearupService");
const {
  getState,
  setState,
  clearState,
  isAdmin,
} = require("../../bot/middleware");
const {
  adminGearupMenuWithList,
  adminGearupPackagePanel,
  cancelKeyboard,
  adminMainMenu,
} = require("../../utils/keyboards");
const logger = require("../../utils/logger");
const { replaceMessage } = require("../../utils/telegramMessages");
const axios = require("axios");

async function showAdminMenu(bot, chatId, messageId = null) {
  const packages = await gearupService.listPackages({ activeOnly: false });
  let text = "🎮 <b>GearUp VPN Packages</b>\n\n";
  if (!packages.length) {
    text += "No packages yet. Add one below.";
  } else {
    for (const pkg of packages) {
      text += `${pkg.active ? "🟢" : "🔴"} <b>${pkg.name}</b>\n`;
      text += `   🇺🇸 $${Number(pkg.price_usd).toFixed(2)} | 🇪🇬 ${Number(pkg.price_egp).toFixed(2)}\n`;
      text += `   📦 avail:${pkg.available || 0} sold:${pkg.sold || 0} removed:${pkg.removed || 0}\n\n`;
    }
  }
  const options = {
    parse_mode: "HTML",
    ...adminGearupMenuWithList(packages),
  };
  if (messageId) {
    await replaceMessage(bot, { chatId, messageId, text, options });
  } else {
    await bot.sendMessage(chatId, text, options);
  }
}

async function showPackagePanel(bot, chatId, packageId, messageId) {
  const pkg = await gearupService.getPackage(packageId);
  if (!pkg) {
    return bot.sendMessage(chatId, "Package not found");
  }
  const text =
    `🔐 <b>${pkg.name}</b> ${pkg.active ? "🟢" : "🔴"}\n\n` +
    `🇺🇸 USD: <b>$${Number(pkg.price_usd).toFixed(2)}</b>\n` +
    `🇪🇬 EGP: <b>${Number(pkg.price_egp).toFixed(2)}</b>\n\n` +
    `📦 Available: <b>${pkg.available || 0}</b>\n` +
    `🛒 Sold: <b>${pkg.sold || 0}</b>\n` +
    `➖ Removed: <b>${pkg.removed || 0}</b>`;
  await replaceMessage(bot, {
    chatId,
    messageId,
    text,
    options: { parse_mode: "HTML", ...adminGearupPackagePanel(pkg) },
  });
}

function register(bot) {
  bot.on("callback_query", async (query) => {
    const data = query.data || "";
    if (!data.startsWith("gearup:admin") && data !== "gearup:admin") return;
    // user buy callbacks handled elsewhere
    if (
      data.startsWith("gearup:buy_") ||
      data === "gearup:cancel_input"
    ) {
      return;
    }

    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, "🛑 Access denied", true);
    }

    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    const adminId = query.from.id;

    try {
      if (data === "gearup:admin") {
        await showAdminMenu(bot, chatId, messageId);
      } else if (data === "gearup:admin_add") {
        setState(adminId, "WAITING_GEARUP_PKG_NAME", {});
        await bot.sendMessage(
          chatId,
          "Step 1/3 — Send package name:\n\n🔤 Example: Monthly VPN",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      } else if (data.startsWith("gearup:admin_pkg:")) {
        await showPackagePanel(bot, chatId, data.split(":")[2], messageId);
      } else if (data.startsWith("gearup:admin_edit_name:")) {
        const packageId = data.split(":")[2];
        setState(adminId, "WAITING_GEARUP_EDIT_NAME_ONLY", { packageId });
        await bot.sendMessage(
          chatId,
          "Send the new package name:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      } else if (data.startsWith("gearup:admin_edit_prices:")) {
        const packageId = data.split(":")[2];
        setState(adminId, "WAITING_GEARUP_EDIT_EGP", { packageId });
        await bot.sendMessage(
          chatId,
          "Step 1/2 — Send new EGP price:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      } else if (data.startsWith("gearup:admin_edit:")) {
        // Legacy callback: treat as edit name.
        const packageId = data.split(":")[2];
        setState(adminId, "WAITING_GEARUP_EDIT_NAME_ONLY", { packageId });
        await bot.sendMessage(
          chatId,
          "Send the new package name:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      } else if (data.startsWith("gearup:admin_toggle:")) {
        const packageId = data.split(":")[2];
        const pkg = await gearupService.getPackage(packageId);
        if (!pkg) {
          return bot.answerCallbackQuery(query.id, "Not found", true);
        }
        await gearupService.setPackageActive(packageId, !pkg.active);
        await showPackagePanel(bot, chatId, packageId, messageId);
      } else if (data.startsWith("gearup:admin_add_pins:")) {
        const packageId = data.split(":")[2];
        setState(adminId, "WAITING_GEARUP_ADD_PINS", { packageId });
        await bot.sendMessage(
          chatId,
          "Send pins (one per line) as text or upload a .txt file:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      } else if (data.startsWith("gearup:admin_remove_pins:")) {
        const packageId = data.split(":")[2];
        const pkg = await gearupService.getPackage(packageId);
        setState(adminId, "WAITING_GEARUP_REMOVE_COUNT", { packageId });
        await bot.sendMessage(
          chatId,
          `How many available pins to remove?\nAvailable: <b>${pkg?.available || 0}</b>`,
          {
            parse_mode: "HTML",
            ...cancelKeyboard("en", "admin:cancel_input"),
          },
        );
      }
      bot.answerCallbackQuery(query.id);
    } catch (error) {
      logger.error("ADMIN_GEARUP", `callback error: ${error.message}`);
      bot.answerCallbackQuery(query.id, "Error", true);
    }
  });

  bot.on("message", async (msg) => {
    if (!isAdmin(msg.from.id)) return;
    const state = getState(msg.from.id);
    if (!state.step || !String(state.step).startsWith("WAITING_GEARUP")) return;

    const adminId = msg.from.id;
    const chatId = msg.chat.id;

    try {
      if (state.step === "WAITING_GEARUP_PKG_NAME") {
        if (!msg.text) return;
        const name = msg.text.trim();
        if (!name) {
          return bot.sendMessage(chatId, "Invalid name. Try again.");
        }
        setState(adminId, "WAITING_GEARUP_PKG_EGP", { name });
        return bot.sendMessage(
          chatId,
          "Step 2/3 — Send price in EGP:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      }

      if (state.step === "WAITING_GEARUP_PKG_EGP") {
        if (!msg.text) return;
        const priceEgp = parseFloat(msg.text.trim());
        if (!(priceEgp > 0)) {
          return bot.sendMessage(chatId, "Invalid EGP price. Try again.");
        }
        setState(adminId, "WAITING_GEARUP_PKG_USD", {
          ...state.data,
          priceEgp,
        });
        return bot.sendMessage(
          chatId,
          "Step 3/3 — Send price in USD:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      }

      if (state.step === "WAITING_GEARUP_PKG_USD") {
        if (!msg.text) return;
        const priceUsd = parseFloat(msg.text.trim());
        if (!(priceUsd > 0)) {
          return bot.sendMessage(chatId, "Invalid USD price. Try again.");
        }
        const { name, priceEgp } = state.data;
        clearState(adminId);
        await gearupService.addPackage(name, priceEgp, priceUsd);
        await bot.sendMessage(chatId, `✅ Package <b>${name}</b> created.`, {
          parse_mode: "HTML",
        });
        return showAdminMenu(bot, chatId);
      }

      if (state.step === "WAITING_GEARUP_EDIT_NAME_ONLY") {
        if (!msg.text) return;
        const name = msg.text.trim();
        if (!name) {
          return bot.sendMessage(chatId, "Invalid name. Try again.");
        }
        const { packageId } = state.data;
        clearState(adminId);
        await gearupService.updatePackage(packageId, { name });
        await bot.sendMessage(chatId, `✅ Package name updated to <b>${name}</b>.`, {
          parse_mode: "HTML",
        });
        return showAdminMenu(bot, chatId);
      }

      if (state.step === "WAITING_GEARUP_EDIT_NAME") {
        // Legacy combined edit flow — keep working if somehow still pending.
        if (!msg.text) return;
        const name = msg.text.trim();
        if (!name) {
          return bot.sendMessage(chatId, "Invalid name. Try again.");
        }
        setState(adminId, "WAITING_GEARUP_EDIT_EGP", {
          ...state.data,
          name,
        });
        return bot.sendMessage(
          chatId,
          "Step 2/3 — Send new EGP price:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      }

      if (state.step === "WAITING_GEARUP_EDIT_EGP") {
        if (!msg.text) return;
        const priceEgp = parseFloat(msg.text.trim());
        if (!(priceEgp > 0)) {
          return bot.sendMessage(chatId, "Invalid EGP price. Try again.");
        }
        setState(adminId, "WAITING_GEARUP_EDIT_USD", {
          ...state.data,
          priceEgp,
        });
        return bot.sendMessage(
          chatId,
          "Step 2/2 — Send new USD price:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      }

      if (state.step === "WAITING_GEARUP_EDIT_USD") {
        if (!msg.text) return;
        const priceUsd = parseFloat(msg.text.trim());
        if (!(priceUsd > 0)) {
          return bot.sendMessage(chatId, "Invalid USD price. Try again.");
        }
        const { packageId, name, priceEgp } = state.data;
        clearState(adminId);
        const fields = { priceEgp, priceUsd };
        if (name != null) fields.name = name;
        await gearupService.updatePackage(packageId, fields);
        await bot.sendMessage(chatId, "✅ Package prices updated.");
        return showAdminMenu(bot, chatId);
      }

      if (state.step === "WAITING_GEARUP_ADD_PINS") {
        let lines = [];
        if (msg.document) {
          const file = await bot.getFile(msg.document.file_id);
          const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
          const response = await axios.get(fileUrl, { responseType: "text" });
          lines = String(response.data)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
        } else if (msg.text) {
          lines = msg.text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
        } else {
          return bot.sendMessage(chatId, "Send text or a .txt file.");
        }

        const { packageId } = state.data;
        setState(adminId, "WAITING_GEARUP_ADD_COST", { packageId, lines });
        return bot.sendMessage(
          chatId,
          "Send the USD acquisition cost per newly accepted code:",
          cancelKeyboard("en", "admin:cancel_input"),
        );
      }

      if (state.step === "WAITING_GEARUP_ADD_COST") {
        if (!msg.text) return;
        const cost = Number(msg.text.trim());
        if (!(cost > 0)) {
          return bot.sendMessage(chatId, "Invalid USD acquisition cost. Try again.");
        }
        const { packageId, lines } = state.data;
        clearState(adminId);
        const result = await gearupService.addPins(packageId, lines, {
          acquisitionCostUsd: cost,
          origin: "BotAdmin",
          operationId: `bot-admin:${adminId}:pin-import:${Date.now()}`,
        });
        await bot.sendMessage(
          chatId,
          `✅ Added: <b>${result.added}</b>\n⚙️ Duplicates: <b>${result.duplicates}</b>\n⚠️ Invalid: <b>${result.invalid}</b>`,
          { parse_mode: "HTML" },
        );
        return showAdminMenu(bot, chatId);
      }

      if (state.step === "WAITING_GEARUP_REMOVE_COUNT") {
        if (!msg.text) return;
        const count = parseInt(msg.text.trim(), 10);
        const { packageId } = state.data;
        const result = await gearupService.removePins(packageId, count);
        clearState(adminId);

        if (!result.ok) {
          if (result.error === "insufficient_stock") {
            return bot.sendMessage(
              chatId,
              `❌ Only <b>${result.available}</b> available pins. Remove cancelled.`,
              { parse_mode: "HTML" },
            );
          }
          return bot.sendMessage(chatId, "❌ Invalid count or remove failed.");
        }

        await bot.sendMessage(
          chatId,
          `✅ Removed <b>${result.removed}</b> pins. Decrypted list:`,
          { parse_mode: "HTML" },
        );

        const pinText = result.pins.join("\n");
        if (pinText.length <= 3500) {
          await bot.sendMessage(
            chatId,
            `<code>${pinText
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;")}</code>`,
            { parse_mode: "HTML" },
          );
        } else {
          const Buffer = require("buffer").Buffer;
          await bot.sendDocument(
            chatId,
            Buffer.from(pinText, "utf8"),
            { caption: "📄 Removed pins", parse_mode: "HTML" },
            { filename: "removed-pins.txt", contentType: "text/plain" },
          );
        }
        return showAdminMenu(bot, chatId);
      }
    } catch (error) {
      logger.error("ADMIN_GEARUP", `message error: ${error.message}`);
      clearState(adminId);
      bot.sendMessage(chatId, `❌ Error: ${error.message}`, adminMainMenu());
    }
  });
}

module.exports = { register, showAdminMenu };
