const { getDatabase } = require("../database/db");
const {
  encryptPin,
  decryptPin,
  hashPin,
  normalizePin,
} = require("./gearupCrypto");
const logger = require("../utils/logger");
const {
  withKeyLock,
  isOperationInProgress,
} = require("../utils/operationLock");

const MAX_BUY_QTY = 50;
const { insertGearUpPurchaseEvent } = require("./gearupIntegrationService");

async function listPackages({ activeOnly = true } = {}) {
  const db = getDatabase();
  const pkgs = await db.all(
    activeOnly
      ? "SELECT * FROM gearup_packages WHERE active = 1 ORDER BY id ASC"
      : "SELECT * FROM gearup_packages ORDER BY id ASC",
  );
  const result = [];
  for (const pkg of pkgs || []) {
    const counts = await getPinCounts(pkg.id);
    result.push({ ...pkg, ...counts });
  }
  return result;
}

async function getPackage(packageId) {
  const db = getDatabase();
  const pkg = await db.one("SELECT * FROM gearup_packages WHERE id = ?", [
    packageId,
  ]);
  if (!pkg) return null;
  const counts = await getPinCounts(pkg.id);
  return { ...pkg, ...counts };
}

async function getPinCounts(packageId) {
  const db = getDatabase();
  const rows = await db.all(
    "SELECT status, COUNT(*) as count FROM gearup_pins WHERE package_id = ? AND (status <> 'available' OR import_status = 'active') GROUP BY status",
    [packageId],
  );
  const counts = { available: 0, sold: 0, removed: 0 };
  for (const row of rows || []) {
    counts[row.status] = row.count || 0;
  }
  return counts;
}

async function addPackage(name, priceEgp, priceUsd, { operationId = `bot-admin:package-create:${Date.now()}` } = {}) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const previous = await tx.one("SELECT result_json FROM gearup_operation_results WHERE operation_id = ?", [operationId]);
    if (previous) return JSON.parse(previous.result_json).packageId;
    const now = new Date().toISOString();
    const result = await tx.exec(
      "INSERT INTO gearup_packages (name, price_usd, price_egp, active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
      [name, priceUsd, priceEgp, now, now],
    );
    const packageId = Number(result.lastInsertRowid);
    await tx.exec(
      "INSERT INTO gearup_operation_results (operation_id, operation_kind, result_json) VALUES (?, 'package_create', ?)",
      [operationId, JSON.stringify({ packageId })],
    );
    await tx.exec(
      `INSERT INTO gearup_admin_events
       (operation_id, event_kind, source_id, package_id, package_name, price_usd, price_egp, created_at)
       VALUES (?, 'PackageCreated', ?, ?, ?, ?, ?, ?)`,
      [operationId, operationId, packageId, name, priceUsd, priceEgp, now],
    );
    return packageId;
  }, { lockResource: "midasbuy:gearup-admin-events" });
}

async function updatePackage(packageId, fields = {}, {
  operationId = `bot-admin:package-update:${packageId}:${Date.now()}`,
  expectedVersion = null,
} = {}) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const previous = await tx.one("SELECT result_json FROM gearup_operation_results WHERE operation_id = ?", [operationId]);
    if (previous) return JSON.parse(previous.result_json);
    const pkg = await tx.one("SELECT * FROM gearup_packages WITH (UPDLOCK, HOLDLOCK) WHERE id = ?", [packageId]);
    if (!pkg) throw new Error("Package not found");
    if (expectedVersion != null && Number(pkg.package_version) !== Number(expectedVersion)) {
      throw new Error("Package version conflict");
    }
    const sets = [];
    const params = [];
    if (fields.name != null) { sets.push("name = ?"); params.push(fields.name); }
    if (fields.priceUsd != null) { sets.push("price_usd = ?"); params.push(fields.priceUsd); }
    if (fields.priceEgp != null) { sets.push("price_egp = ?"); params.push(fields.priceEgp); }
    if (!sets.length) return { packageId: Number(packageId), packageVersion: pkg.package_version };
    const now = new Date().toISOString();
    sets.push("updated_at = ?", "package_version = package_version + 1");
    params.push(now, packageId, pkg.package_version);
    const changed = await tx.exec(
      `UPDATE gearup_packages SET ${sets.join(", ")} WHERE id = ? AND package_version = ?`,
      params,
    );
    if (changed.changes !== 1) throw new Error("Package version conflict");
    const updated = await tx.one("SELECT * FROM gearup_packages WHERE id = ?", [packageId]);
    const result = { packageId: Number(packageId), packageVersion: Number(updated.package_version) };
    await tx.exec("INSERT INTO gearup_operation_results (operation_id, operation_kind, result_json) VALUES (?, 'package_update', ?)", [operationId, JSON.stringify(result)]);
    await tx.exec(
      `INSERT INTO gearup_admin_events
       (operation_id, event_kind, source_id, package_id, package_name, price_usd, price_egp, created_at)
       VALUES (?, 'PackageUpdated', ?, ?, ?, ?, ?, ?)`,
      [operationId, operationId, packageId, updated.name, updated.price_usd, updated.price_egp, now],
    );
    return result;
  }, { lockResource: "midasbuy:gearup-admin-events" });
}

async function setPackageActive(packageId, active, {
  operationId = `bot-admin:package-active:${packageId}:${Date.now()}`,
  expectedVersion = null,
} = {}) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const previous = await tx.one("SELECT result_json FROM gearup_operation_results WHERE operation_id = ?", [operationId]);
    if (previous) return JSON.parse(previous.result_json);
    const pkg = await tx.one("SELECT * FROM gearup_packages WITH (UPDLOCK, HOLDLOCK) WHERE id = ?", [packageId]);
    if (!pkg) throw new Error("Package not found");
    if (expectedVersion != null && Number(pkg.package_version) !== Number(expectedVersion)) throw new Error("Package version conflict");
    const now = new Date().toISOString();
    const changed = await tx.exec(
      "UPDATE gearup_packages SET active = ?, updated_at = ?, package_version = package_version + 1 WHERE id = ? AND package_version = ?",
      [active ? 1 : 0, now, packageId, pkg.package_version],
    );
    if (changed.changes !== 1) throw new Error("Package version conflict");
    const updated = await tx.one("SELECT * FROM gearup_packages WHERE id = ?", [packageId]);
    const result = { packageId: Number(packageId), active: Boolean(updated.active), packageVersion: Number(updated.package_version) };
    await tx.exec("INSERT INTO gearup_operation_results (operation_id, operation_kind, result_json) VALUES (?, 'package_active', ?)", [operationId, JSON.stringify(result)]);
    await tx.exec(
      `INSERT INTO gearup_admin_events
       (operation_id, event_kind, source_id, package_id, package_name, price_usd, price_egp, created_at)
       VALUES (?, 'PackageActiveChanged', ?, ?, ?, ?, ?, ?)`,
      [operationId, operationId, packageId, updated.name, updated.price_usd, updated.price_egp, now],
    );
    return result;
  }, { lockResource: "midasbuy:gearup-admin-events" });
}

async function addPins(packageId, pinLines, {
  operationId = `bot-admin-import:${packageId}:${Date.now()}`,
  acquisitionCostUsd,
  origin = "BotAdmin",
  importBatchId = operationId,
} = {}) {
  const db = getDatabase();
  const cost = Number(acquisitionCostUsd);
  if (!Number.isFinite(cost) || cost <= 0) {
    throw new Error("A positive USD acquisition cost is required for every import");
  }
  if (!["BotAdmin", "MoneyTracker"].includes(origin)) {
    throw new Error("Invalid GearUp PIN origin");
  }
  const importStatus = origin === "MoneyTracker" ? "pending_expense" : "active";
  return db.transaction(async (tx) => {
    const previous = await tx.one(
      "SELECT result_json FROM gearup_operation_results WHERE operation_id = ?",
      [operationId],
    );
    if (previous) return JSON.parse(previous.result_json);
    const pkg = await tx.one("SELECT id FROM gearup_packages WHERE id = ?", [packageId]);
    if (!pkg) throw new Error("Package not found");
    const acceptedPinIds = [];
    let duplicates = 0;
    let invalid = 0;
    const now = new Date().toISOString();
    for (const raw of pinLines || []) {
      const pin = normalizePin(raw);
      if (!pin) {
        invalid++;
        continue;
      }
      try {
        const pinHash = hashPin(pin);
        const exists = await tx.one("SELECT id FROM gearup_pins WITH (UPDLOCK, HOLDLOCK) WHERE pin_hash = ?", [pinHash]);
        if (exists) {
          duplicates++;
          continue;
        }
        const inserted = await tx.exec(
          `INSERT INTO gearup_pins
           (package_id, pin_encrypted, pin_hash, status, created_at, acquisition_cost_usd,
            import_batch_id, origin, import_status)
           VALUES (?, ?, ?, 'available', ?, ?, ?, ?, ?)`,
          [packageId, encryptPin(pin), pinHash, now, cost.toFixed(4), importBatchId, origin, importStatus],
        );
        acceptedPinIds.push(Number(inserted.lastInsertRowid));
      } catch (error) {
        if (String(error.message || "").toLowerCase().includes("unique")) {
          duplicates++;
        } else {
          throw error;
        }
      }
    }
    const result = {
      added: acceptedPinIds.length, duplicates, invalid, acceptedPinIds,
      operationId, importBatchId, acquisitionCostUsd: cost,
      acceptedTotalUsd: Number((acceptedPinIds.length * cost).toFixed(4)),
      pendingExpense: acceptedPinIds.length > 0,
    };
    await tx.exec(
      "INSERT INTO gearup_operation_results (operation_id, operation_kind, result_json) VALUES (?, 'pin_import', ?)",
      [operationId, JSON.stringify(result)],
    );
    if (acceptedPinIds.length) {
      await tx.exec(
        `INSERT INTO gearup_admin_events
         (operation_id, event_kind, source_id, package_id, accepted_pin_ids_json,
          accepted_quantity, acquisition_cost_usd, accepted_total_usd, created_at)
         VALUES (?, 'PinImportAccepted', ?, ?, ?, ?, ?, ?, ?)`,
        [operationId, operationId, packageId, JSON.stringify(acceptedPinIds),
          acceptedPinIds.length, cost.toFixed(4), result.acceptedTotalUsd, now],
      );
    }
    return result;
  }, { lockResource: "midasbuy:gearup-admin-events" });
}

async function acknowledgePinImport(operationId) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const result = await tx.one(
      "SELECT result_json FROM gearup_operation_results WHERE operation_id = ?",
      [operationId],
    );
    if (!result) throw new Error("PIN import operation not found");
    const parsed = JSON.parse(result.result_json);
    const pins = await tx.exec(
      "UPDATE gearup_pins SET import_status = 'active' WHERE import_batch_id = ? AND import_status = 'pending_expense'",
      [parsed.importBatchId],
    );
    parsed.pendingExpense = false;
    parsed.activated = Number(pins.changes || 0);
    await tx.exec(
      "UPDATE gearup_operation_results SET result_json = ? WHERE operation_id = ?",
      [JSON.stringify(parsed), operationId],
    );
    return parsed;
  }, { lockResource: "midasbuy:gearup-admin-events" });
}

async function claimManualPins(packageId, count, { operationId, orderId } = {}) {
  if (!operationId || !orderId) throw new Error("Manual claim operationId and orderId are required");
  const requested = parseInt(count, 10);
  if (!Number.isInteger(requested) || requested <= 0 || requested > MAX_BUY_QTY) {
    throw new Error("Invalid manual PIN claim quantity");
  }
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const previous = await tx.one("SELECT result_json FROM gearup_operation_results WHERE operation_id = ?", [operationId]);
    if (previous) {
      const saved = JSON.parse(previous.result_json);
      const rows = await tx.all(
        `SELECT id, pin_encrypted FROM gearup_pins WHERE id IN (${saved.pinIds.map(() => "?").join(",")})`,
        saved.pinIds,
      );
      return { ...saved, encryptedPins: rows.map((pin) => pin.pin_encrypted) };
    }
    const pins = await tx.all(
      `SELECT TOP (?) id, pin_encrypted FROM gearup_pins WITH (UPDLOCK, READPAST)
       WHERE package_id = ? AND status = 'available' AND import_status = 'active'
       ORDER BY id ASC`,
      [requested, packageId],
    );
    if (pins.length < requested) throw new Error("Insufficient GearUp stock");
    const ids = pins.map((pin) => pin.id);
    const now = new Date().toISOString();
    const update = await tx.exec(
      `UPDATE gearup_pins SET status = 'sold', sold_at = ?, manual_claim_operation_id = ?,
       manual_claim_order_id = ? WHERE id IN (${ids.map(() => "?").join(",")}) AND status = 'available'`,
      [now, operationId, orderId, ...ids],
    );
    if (update.changes !== ids.length) throw new Error("Manual PIN claim race");
    const result = { operationId, orderId, packageId, pinIds: ids, encryptedPins: pins.map((pin) => pin.pin_encrypted) };
    await tx.exec(
      "INSERT INTO gearup_operation_results (operation_id, operation_kind, result_json) VALUES (?, 'manual_pin_claim', ?)",
      [operationId, JSON.stringify({ ...result, encryptedPins: undefined })],
    );
    return result;
  }, { lockResource: "midasbuy:gearup-admin-events" });
}

async function restoreManualPins(operationId, orderId) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const result = await tx.one("SELECT result_json FROM gearup_operation_results WHERE operation_id = ? AND operation_kind = 'manual_pin_claim'", [operationId]);
    if (!result) throw new Error("Manual claim operation not found");
    const parsed = JSON.parse(result.result_json);
    if (parsed.orderId !== orderId) throw new Error("Manual claim order mismatch");
    const update = await tx.exec(
      `UPDATE gearup_pins SET status = 'available', sold_at = NULL,
       manual_claim_operation_id = NULL, manual_claim_order_id = NULL, restored_at = ?
       WHERE manual_claim_operation_id = ? AND manual_claim_order_id = ? AND status = 'sold' AND restored_at IS NULL`,
      [new Date().toISOString(), operationId, orderId],
    );
    return { operationId, orderId, restored: Number(update.changes || 0) };
  }, { lockResource: "midasbuy:gearup-admin-events" });
}

async function removePins(packageId, count, { operationId = `bot-admin:pin-remove:${packageId}:${Date.now()}` } = {}) {
  return withKeyLock(`gearup:remove:${packageId}`, async () => {
    const db = getDatabase();
    const n = parseInt(count, 10);
    if (!Number.isInteger(n) || n <= 0) return { ok: false, error: "invalid_count" };
    return db.transaction(async (tx) => {
      const previous = await tx.one("SELECT result_json FROM gearup_operation_results WHERE operation_id = ?", [operationId]);
      if (previous) {
        const saved = JSON.parse(previous.result_json);
        const rows = await tx.all(`SELECT id, pin_encrypted FROM gearup_pins WHERE id IN (${saved.pinIds.map(() => "?").join(",")})`, saved.pinIds);
        return { ...saved, pins: rows.map((pin) => decryptPin(pin.pin_encrypted)) };
      }
      const pins = await tx.all(
        "SELECT TOP (?) id, pin_encrypted FROM gearup_pins WITH (UPDLOCK, READPAST) WHERE package_id = ? AND status = 'available' AND import_status = 'active' ORDER BY id ASC",
        [n, packageId],
      );
      if (pins.length < n) return { ok: false, error: "insufficient_stock", available: pins.length };
      const ids = pins.map((pin) => pin.id);
      const now = new Date().toISOString();
      const update = await tx.exec(
        `UPDATE gearup_pins SET status = 'removed', removed_at = ? WHERE id IN (${ids.map(() => "?").join(",")}) AND status = 'available'`,
        [now, ...ids],
      );
      if (update.changes !== n) throw new Error("GearUp PIN removal race");
      const result = { ok: true, removed: n, pinIds: ids };
      await tx.exec("INSERT INTO gearup_operation_results (operation_id, operation_kind, result_json) VALUES (?, 'pin_remove', ?)", [operationId, JSON.stringify(result)]);
      await tx.exec(
        `INSERT INTO gearup_admin_events
         (operation_id, event_kind, source_id, package_id, accepted_pin_ids_json, accepted_quantity, created_at)
         VALUES (?, 'PinRemoval', ?, ?, ?, ?, ?)`,
        [operationId, operationId, packageId, JSON.stringify(ids), n, now],
      );
      return { ...result, pins: pins.map((pin) => decryptPin(pin.pin_encrypted)) };
    }, { lockResource: "midasbuy:gearup-admin-events" });
  });
}

async function purchasePins({
  telegramId,
  packageId,
  quantity,
  currency,
}) {
  return withKeyLock(`gearup:buy:${telegramId}`, async () => {
    const db = getDatabase();
    const qty = parseInt(quantity, 10);
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_BUY_QTY) {
      return { ok: false, error: "invalid_quantity" };
    }
    if (currency !== "usd" && currency !== "egp") {
      return { ok: false, error: "invalid_currency" };
    }

    const user = await db.one(
      "SELECT * FROM users WHERE telegram_id = ?",
      [String(telegramId)],
    );
    if (!user) return { ok: false, error: "user_not_found" };

    const pkg = await db.one(
      "SELECT * FROM gearup_packages WHERE id = ? AND active = 1",
      [packageId],
    );
    if (!pkg) return { ok: false, error: "package_not_found" };

    const unitPrice = currency === "usd" ? pkg.price_usd : pkg.price_egp;
    const totalPrice = unitPrice * qty;

    const balanceUsdBefore = user.balance_usd || 0;
    const balanceEgpBefore = user.balance_egp || 0;

    if (currency === "usd" && balanceUsdBefore < totalPrice) {
      return {
        ok: false,
        error: "insufficient_balance",
        balance: balanceUsdBefore,
        price: totalPrice,
      };
    }
    if (currency === "egp" && balanceEgpBefore < totalPrice) {
      return {
        ok: false,
        error: "insufficient_balance",
        balance: balanceEgpBefore,
        price: totalPrice,
      };
    }

    const availableRow = await db.one(
      "SELECT COUNT(*) as count FROM gearup_pins WHERE package_id = ? AND status = 'available' AND import_status = 'active'",
      [packageId],
    );
    if ((availableRow?.count || 0) < qty) {
      return {
        ok: false,
        error: "insufficient_stock",
        available: availableRow?.count || 0,
      };
    }

    let debitResult;
    if (currency === "usd") {
      debitResult = await db.exec(
        "UPDATE users SET balance_usd = balance_usd - ?, balance = balance - ? WHERE telegram_id = ? AND balance_usd >= ?",
        [totalPrice, totalPrice, String(telegramId), totalPrice],
      );
    } else {
      debitResult = await db.exec(
        "UPDATE users SET balance_egp = balance_egp - ? WHERE telegram_id = ? AND balance_egp >= ?",
        [totalPrice, String(telegramId), totalPrice],
      );
    }
    if (!debitResult.changes) {
      return { ok: false, error: "insufficient_balance" };
    }

    const updatedUser = await db.one(
      "SELECT * FROM users WHERE telegram_id = ?",
      [String(telegramId)],
    );
    const balanceUsdAfter = updatedUser.balance_usd || 0;
    const balanceEgpAfter = updatedUser.balance_egp || 0;

    const purchaseInsert = await db.exec(
      `INSERT INTO gearup_purchases
        (user_id, package_id, quantity, currency, unit_price, total_price,
         balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?)`,
      [
        user.id,
        pkg.id,
        qty,
        currency,
        unitPrice,
        totalPrice,
        balanceUsdBefore,
        balanceUsdAfter,
        balanceEgpBefore,
        balanceEgpAfter,
        new Date().toISOString(),
      ],
    );
    const purchaseId = Number(purchaseInsert.lastInsertRowid);

    const pins = await db.all(
      "SELECT id, pin_encrypted FROM gearup_pins WHERE package_id = ? AND status = 'available' AND import_status = 'active' ORDER BY id ASC OFFSET 0 ROWS FETCH NEXT ? ROWS ONLY",
      [packageId, qty],
    );
    if (!pins || pins.length < qty) {
      await refundPurchase(db, telegramId, currency, totalPrice);
      await db.exec(
        "UPDATE gearup_purchases SET status = 'failed' WHERE id = ?",
        [purchaseId],
      );
      return {
        ok: false,
        error: "insufficient_stock",
        available: pins?.length || 0,
      };
    }

    const ids = pins.map((p) => p.id);
    const placeholders = ids.map(() => "?").join(",");
    const now = new Date().toISOString();
    const claim = await db.exec(
      `UPDATE gearup_pins SET status = 'sold', sold_at = ?, purchase_id = ?
       WHERE id IN (${placeholders}) AND status = 'available'`,
      [now, purchaseId, ...ids],
    );
    if (claim.changes !== qty) {
      await refundPurchase(db, telegramId, currency, totalPrice);
      await db.exec(
        "UPDATE gearup_purchases SET status = 'failed' WHERE id = ?",
        [purchaseId],
      );
      await db.exec(
        `UPDATE gearup_pins SET status = 'available', sold_at = NULL, purchase_id = NULL
         WHERE purchase_id = ? AND status = 'sold'`,
        [purchaseId],
      );
      return { ok: false, error: "claim_failed" };
    }

    let decrypted;
    try {
      decrypted = pins.map((p) => decryptPin(p.pin_encrypted));
    } catch (error) {
      logger.error("GEARUP", `Decrypt failed after sale: ${error.message}`);
      await refundPurchase(db, telegramId, currency, totalPrice);
      await db.exec(
        "UPDATE gearup_purchases SET status = 'failed' WHERE id = ?",
        [purchaseId],
      );
      await db.exec(
        `UPDATE gearup_pins SET status = 'available', sold_at = NULL, purchase_id = NULL
         WHERE purchase_id = ?`,
        [purchaseId],
      );
      return { ok: false, error: "decrypt_failed" };
    }

    try {
      await db.exec(
        `INSERT INTO balance_history
          (user_id, action_type, action_id, amount_usd, amount_egp,
           balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, created_at)
         VALUES (?, 'gearup_purchase', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          user.id,
          `gearup_${purchaseId}`,
          currency === "usd" ? -totalPrice : 0,
          currency === "egp" ? -totalPrice : 0,
          balanceUsdBefore,
          balanceUsdAfter,
          balanceEgpBefore,
          balanceEgpAfter,
          now,
        ],
      );
    } catch (error) {
      logger.warn("GEARUP", `balance_history insert: ${error.message}`);
    }

    return {
      ok: true,
      purchaseId,
      package: pkg,
      quantity: qty,
      currency,
      unitPrice,
      totalPrice,
      balanceUsdBefore,
      balanceUsdAfter,
      balanceEgpBefore,
      balanceEgpAfter,
      pins: decrypted,
      user,
    };
  });
}

async function refundPurchase(db, telegramId, currency, amount) {
  if (currency === "usd") {
    await db.exec(
      "UPDATE users SET balance_usd = balance_usd + ?, balance = balance + ? WHERE telegram_id = ?",
      [amount, amount, String(telegramId)],
    );
  } else {
    await db.exec(
      "UPDATE users SET balance_egp = balance_egp + ? WHERE telegram_id = ?",
      [amount, String(telegramId)],
    );
  }
}

async function purchasePinsAtomic({ telegramId, packageId, quantity, currency }) {
    const qty = parseInt(quantity, 10);
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_BUY_QTY) {
      return { ok: false, error: "invalid_quantity" };
    }
    if (currency !== "usd" && currency !== "egp") {
      return { ok: false, error: "invalid_currency" };
    }

    const db = getDatabase();
    const result = await db.transaction(async (tx) => {
      const user = await tx.one(
        "SELECT * FROM users WITH (UPDLOCK, HOLDLOCK) WHERE telegram_id = ?",
        [String(telegramId)],
      );
      if (!user) return { ok: false, error: "user_not_found" };
      const pkg = await tx.one(
        "SELECT * FROM gearup_packages WITH (UPDLOCK, HOLDLOCK) WHERE id = ? AND active = 1",
        [packageId],
      );
      if (!pkg) return { ok: false, error: "package_not_found" };

      const unitPrice = Number(currency === "usd" ? pkg.price_usd : pkg.price_egp);
      const totalPrice = unitPrice * qty;
      const usdBefore = Number(user.balance_usd || 0);
      const egpBefore = Number(user.balance_egp || 0);
      const balance = currency === "usd" ? usdBefore : egpBefore;
      if (balance < totalPrice) {
        return { ok: false, error: "insufficient_balance", balance, price: totalPrice };
      }

      const pins = await tx.all(
        `SELECT TOP (?) id, pin_encrypted FROM gearup_pins WITH (UPDLOCK, READPAST)
         WHERE package_id = ? AND status = 'available' AND import_status = 'active'
         ORDER BY id ASC`,
        [qty, packageId],
      );
      if (pins.length < qty) {
        return { ok: false, error: "insufficient_stock", available: pins.length };
      }
      let decrypted;
      try {
        decrypted = pins.map((pin) => decryptPin(pin.pin_encrypted));
      } catch (error) {
        throw new Error(`Could not decrypt GearUp PIN: ${error.message}`);
      }

      const now = new Date().toISOString();
      const usdAfter = currency === "usd" ? usdBefore - totalPrice : usdBefore;
      const egpAfter = currency === "egp" ? egpBefore - totalPrice : egpBefore;
      await tx.exec(
        currency === "usd"
          ? "UPDATE users SET balance_usd = balance_usd - ?, balance = balance - ? WHERE id = ? AND balance_usd >= ?"
          : "UPDATE users SET balance_egp = balance_egp - ? WHERE id = ? AND balance_egp >= ?",
        currency === "usd"
          ? [totalPrice, totalPrice, user.id, totalPrice]
          : [totalPrice, user.id, totalPrice],
      );
      const purchase = await tx.exec(
        `INSERT INTO gearup_purchases
         (user_id, package_id, quantity, currency, unit_price, total_price,
          balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?)`,
        [user.id, pkg.id, qty, currency, unitPrice, totalPrice, usdBefore, usdAfter, egpBefore, egpAfter, now],
      );
      const purchaseId = Number(purchase.lastInsertRowid);
      const ids = pins.map((pin) => pin.id);
      const placeholders = ids.map(() => "?").join(",");
      const claim = await tx.exec(
        `UPDATE gearup_pins SET status = 'sold', sold_at = ?, purchase_id = ?
         WHERE id IN (${placeholders}) AND status = 'available' AND import_status = 'active'`,
        [now, purchaseId, ...ids],
      );
      if (claim.changes !== qty) throw new Error("GearUp PIN claim race");

      await tx.exec(
        `INSERT INTO balance_history
         (user_id, action_type, action_id, amount_usd, amount_egp,
          balance_usd_before, balance_usd_after, balance_egp_before, balance_egp_after, created_at)
         VALUES (?, 'gearup_purchase', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [user.id, `gearup_${purchaseId}`, currency === "usd" ? -totalPrice : 0,
          currency === "egp" ? -totalPrice : 0, usdBefore, usdAfter, egpBefore, egpAfter, now],
      );
      await insertGearUpPurchaseEvent(tx, {
        id: purchaseId,
        package_id: pkg.id,
        quantity: qty,
        currency,
        total_price: totalPrice,
      });
      return {
        ok: true, purchaseId, package: pkg, quantity: qty, currency, unitPrice,
        totalPrice, balanceUsdBefore: usdBefore, balanceUsdAfter: usdAfter,
        balanceEgpBefore: egpBefore, balanceEgpAfter: egpAfter, pins: decrypted, user,
      };
    }, { lockResource: "midasbuy:integration-events" });
    return result;
}

module.exports = {
  listPackages,
  getPackage,
  getPinCounts,
  addPackage,
  updatePackage,
  setPackageActive,
  addPins,
  acknowledgePinImport,
  claimManualPins,
  restoreManualPins,
  removePins,
  purchasePins,
  purchasePinsAtomic,
  MAX_BUY_QTY,
  isOperationInProgress,
};
