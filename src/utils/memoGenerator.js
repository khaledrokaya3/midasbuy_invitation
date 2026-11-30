// Changes: New file — unique memo generator for Binance Internal Transfer invoices.
// Format: MB-XXXXXX (6 random uppercase hex chars). Checks DB for uniqueness
// against pending invoices to prevent memo collision.

const crypto = require("crypto");
const { getDatabase } = require("../database/db");

async function generateMemo() {
  const db = getDatabase();
  let memo;
  let attempts = 0;
  let existing;
  do {
    const rand = crypto
      .randomBytes(4)
      .toString("hex")
      .toUpperCase()
      .slice(0, 6);
    memo = `MB-${rand}`;
    existing = await db.one(
      "SELECT id FROM deposits WHERE memo = ? AND status = 'pending'",
      [memo],
    );
    attempts++;
    if (attempts > 100)
      throw new Error("Could not generate unique memo after 100 attempts");
  } while (existing);
  return memo;
}

module.exports = { generateMemo };
