const crypto = require("crypto");

const MAX_PIN_LENGTH = 512;

function getKeyMaterial() {
  const raw = process.env.GEARUP_PIN_ENCRYPTION_KEY || "";
  if (!raw || raw.length < 16) {
    throw new Error(
      "GEARUP_PIN_ENCRYPTION_KEY must be set (min 16 characters)",
    );
  }
  return crypto.createHash("sha256").update(raw).digest();
}

function normalizePin(pin) {
  return String(pin || "").trim();
}

function hashPin(pin) {
  const normalized = normalizePin(pin);
  const key = getKeyMaterial();
  return crypto.createHmac("sha256", key).update(normalized).digest("hex");
}

function encryptPin(pin) {
  const normalized = normalizePin(pin);
  if (!normalized) {
    throw new Error("Empty pin");
  }
  if (normalized.length > MAX_PIN_LENGTH) {
    throw new Error("Pin too long");
  }
  const key = getKeyMaterial();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(normalized, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

function decryptPin(payload) {
  const parts = String(payload || "").split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted pin format");
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = getKeyMaterial();
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const data = Buffer.from(dataB64, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString("utf8");
}

module.exports = {
  normalizePin,
  hashPin,
  encryptPin,
  decryptPin,
  MAX_PIN_LENGTH,
};
