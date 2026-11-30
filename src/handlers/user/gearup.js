const gearupService = require("../../services/gearupService");
const userService = require("../../services/userService");
const {
  getState,
  setState,
  clearState,
} = require("../../bot/middleware");
const { t } = require("../../utils/i18n");
const {
  gearupPackagesMenuWithButtons,
  cancelKeyboard,
} = require("../../utils/keyboards");
const { notifyAdmins, parseAdminIds } = require("../../utils/notifyAdmins");
const logger = require("../../utils/logger");
const { isOperationInProgress } = require("../../utils/operationLock");

async function handleGearupMenu(bot, chatId, telegramId) {
  try {
    const packages = await gearupService.listPackages({ activeOnly: true });
    if (!packages.length) {
      const msg = await t(telegramId, "gearup.no_packages");
      return bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
    }

    const user = await userService.getUserById(telegramId);
    const header = await t(telegramId, "gearup.list_header", {
      balanceUsd: (user?.balance_usd || 0).toFixed(2),
      balanceEgp: (user?.balance_egp || 0).toFixed(2),
    });

    await bot.sendMessage(chatId, header, {
      parse_mode: "HTML",
      ...gearupPackagesMenuWithButtons(packages, user?.language || "en"),
    });
  } catch (error) {
    logger.error("GEARUP", `menu error: ${error.message}`);
  }
}

async function promptQuantity(bot, chatId, telegramId, packageId, currency) {
  const pkg = await gearupService.getPackage(packageId);
  if (!pkg || !pkg.active) {
    const msg = await t(telegramId, "gearup.package_not_found");
    return bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
  }
  if ((pkg.available || 0) <= 0) {
    const msg = await t(telegramId, "gearup.out_of_stock");
    return bot.sendMessage(chatId, msg, { parse_mode: "HTML" });
  }

  const user = await userService.getUserById(telegramId);
  setState(telegramId, "WAITING_GEARUP_QTY", {
    packageId: Number(packageId),
    currency,
  });

  const unit =
    currency === "usd"
      ? `$${Number(pkg.price_usd).toFixed(2)}`
      : `${Number(pkg.price_egp).toFixed(2)} EGP`;
  const prompt = await t(telegramId, "gearup.enter_quantity", {
    name: pkg.name,
    unit,
    stock: String(pkg.available || 0),
    max: String(gearupService.MAX_BUY_QTY),
  });
  bot.sendMessage(chatId, prompt, {
    parse_mode: "HTML",
    ...cancelKeyboard(user?.language || "en", "gearup:cancel_input"),
  });
}

async function sendReceiptAndPins(bot, chatId, receipt, pins) {
  await bot.sendMessage(chatId, receipt, { parse_mode: "HTML" });

  const pinBlock = pins.join("\n");
  if (pinBlock.length <= 3500) {
    // One <pre> block so Telegram copies all pins together
    await bot.sendMessage(chatId, `<pre>${escapeHtml(pinBlock)}</pre>`, {
      parse_mode: "HTML",
    });
    return;
  }

  const Buffer = require("buffer").Buffer;
  await bot.sendDocument(
    chatId,
    Buffer.from(pinBlock, "utf8"),
    { caption: "📄 GearUp pins", parse_mode: "HTML" },
    { filename: "gearup-pins.txt", contentType: "text/plain" },
  );
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function completePurchase(bot, msg, quantity) {
  const telegramId = String(msg.from.id);
  const state = getState(telegramId);
  const { packageId, currency } = state.data || {};
  clearState(telegramId);

  try {
    const result = await gearupService.purchasePinsAtomic({
      telegramId,
      packageId,
      quantity,
      currency,
    });

    if (!result.ok) {
      const errKey = {
        invalid_quantity: "gearup.invalid_quantity",
        insufficient_balance: "gearup.insufficient_balance",
        insufficient_stock: "gearup.insufficient_stock",
        package_not_found: "gearup.package_not_found",
        claim_failed: "gearup.purchase_failed",
        decrypt_failed: "gearup.purchase_failed",
      }[result.error] || "gearup.purchase_failed";

      const vars = {};
      if (result.error === "insufficient_balance") {
        vars.price = Number(result.price || 0).toFixed(2);
        vars.balance = Number(result.balance || 0).toFixed(2);
        vars.currency = currency === "usd" ? "USD" : "EGP";
      }
      if (result.error === "insufficient_stock") {
        vars.available = String(result.available || 0);
      }
      const errMsg = await t(telegramId, errKey, vars);
      return bot.sendMessage(msg.chat.id, errMsg, { parse_mode: "HTML" });
    }

    const priceLabel =
      currency === "usd"
        ? `🇺🇸 $${result.totalPrice.toFixed(2)}`
        : `🇪🇬 ${result.totalPrice.toFixed(2)}`;
    const balBefore =
      currency === "usd"
        ? `🇺🇸 $${result.balanceUsdBefore.toFixed(2)}`
        : `🇪🇬 ${result.balanceEgpBefore.toFixed(2)}`;
    const balAfter =
      currency === "usd"
        ? `🇺🇸 $${result.balanceUsdAfter.toFixed(2)}`
        : `🇪🇬 ${result.balanceEgpAfter.toFixed(2)}`;
    const dateStr = new Date().toISOString().replace("T", " ").slice(0, 19);

    const receipt = await t(telegramId, "gearup.receipt", {
      receiptId: String(result.purchaseId),
      name: result.package.name,
      quantity: String(result.quantity),
      price: priceLabel,
      balanceBefore: balBefore,
      balanceAfter: balAfter,
      date: dateStr,
    });

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await sendReceiptAndPins(bot, msg.chat.id, receipt, result.pins);
        break;
      } catch (sendErr) {
        logger.warn(
          "GEARUP",
          `Send pins attempt ${attempt + 1}: ${sendErr.message}`,
        );
        if (attempt === 2) throw sendErr;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }

    const pins = Array.isArray(result.pins) ? result.pins : [];
    const pinBlock = pins.join("\n");
    const adminHeader =
      `🎮 <b>GearUp Purchase</b>\n` +
      `📎 Receipt: <code>#${result.purchaseId}</code>\n` +
      `👤 @${result.user.username || "N/A"} (<code>${telegramId}</code>)\n` +
      `📦 ${result.package.name} × ${result.quantity}\n` +
      `💵 ${priceLabel}\n` +
      `💰 ${balBefore} → ${balAfter}`;

    if (pinBlock && pinBlock.length <= 3000) {
      await notifyAdmins(
        bot,
        `${adminHeader}\n\n🔑 <b>Codes:</b>\n<pre>${escapeHtml(pinBlock)}</pre>`,
      );
    } else {
      await notifyAdmins(bot, adminHeader);
      if (pinBlock) {
        const Buffer = require("buffer").Buffer;
        const adminIds = parseAdminIds();
        const doc = Buffer.from(pinBlock, "utf8");
        for (const adminId of adminIds) {
          try {
            await bot.sendDocument(
              adminId,
              doc,
              {
                caption: `📄 GearUp pins — receipt #${result.purchaseId}`,
                parse_mode: "HTML",
              },
              {
                filename: `gearup-pins-${result.purchaseId}.txt`,
                contentType: "text/plain",
              },
            );
          } catch (adminDocErr) {
            logger.warn(
              "GEARUP",
              `Admin pin document to ${adminId} failed: ${adminDocErr.message}`,
            );
          }
        }
      }
    }
  } catch (error) {
    if (isOperationInProgress(error)) {
      return bot.sendMessage(
        msg.chat.id,
        await t(telegramId, "gearup.busy"),
        { parse_mode: "HTML" },
      );
    }
    logger.error("GEARUP", `purchase error: ${error.message}`);
    bot.sendMessage(
      msg.chat.id,
      await t(telegramId, "gearup.purchase_failed"),
      { parse_mode: "HTML" },
    );
  }
}

async function handleQuantityMessage(bot, msg) {
  const telegramId = String(msg.from.id);
  const state = getState(telegramId);
  if (state.step !== "WAITING_GEARUP_QTY") return false;
  if (!msg.text || msg.text.startsWith("/")) return true;

  const qty = parseInt(msg.text.trim(), 10);
  if (!Number.isInteger(qty) || qty <= 0 || qty > gearupService.MAX_BUY_QTY) {
    const err = await t(telegramId, "gearup.invalid_quantity", {
      max: String(gearupService.MAX_BUY_QTY),
    });
    await bot.sendMessage(msg.chat.id, err, { parse_mode: "HTML" });
    return true;
  }

  await completePurchase(bot, msg, qty);
  return true;
}

async function handleCallbackQuery(bot, query) {
  const chatId = query.message.chat.id;
  const telegramId = String(query.from.id);
  const data = query.data || "";

  try {
    if (data === "user:gearup") {
      await handleGearupMenu(bot, chatId, telegramId);
    } else if (data.startsWith("gearup:buy_usd:")) {
      await promptQuantity(bot, chatId, telegramId, data.split(":")[2], "usd");
    } else if (data.startsWith("gearup:buy_egp:")) {
      await promptQuantity(bot, chatId, telegramId, data.split(":")[2], "egp");
    } else if (data === "gearup:cancel_input") {
      clearState(telegramId);
      try {
        await bot.deleteMessage(chatId, query.message.message_id);
      } catch {
        await bot.sendMessage(
          chatId,
          await t(telegramId, "input.cancelled"),
          { parse_mode: "HTML" },
        );
      }
    }
    bot.answerCallbackQuery(query.id);
  } catch (error) {
    logger.error("GEARUP", `callback error: ${error.message}`);
    bot.answerCallbackQuery(query.id, "Error", true);
  }
}

function register(bot) {
  bot.on("callback_query", (query) => {
    const data = query.data || "";
    if (
      data === "user:gearup" ||
      data === "gearup:cancel_input" ||
      data.startsWith("gearup:buy_usd:") ||
      data.startsWith("gearup:buy_egp:")
    ) {
      handleCallbackQuery(bot, query);
    }
  });

  bot.on("message", async (msg) => {
    if (!msg.from) return;
    const state = getState(msg.from.id);
    if (state.step === "WAITING_GEARUP_QTY") {
      await handleQuantityMessage(bot, msg);
    }
  });
}

module.exports = { register, handleGearupMenu };
