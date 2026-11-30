const PERCENT_TOKEN = /^[\d٠-٩]+[%٪]+$/;
const TRAILING_PERCENT = /(?:[\s\u00a0]*)[\d٠-٩]+[%٪]+\s*$/;

function cleanSharerName(raw) {
  let name = String(raw || "").replace(/\s+/g, " ").trim();
  if (!name) return null;
  name = name.replace(TRAILING_PERCENT, "").trim();
  if (!name || PERCENT_TOKEN.test(name)) return null;
  return name;
}

function lastNameToken(parts) {
  for (let i = parts.length - 1; i >= 0; i--) {
    const cleaned = cleanSharerName(parts[i]);
    if (cleaned) return cleaned;
  }
  return null;
}

function extractSharerNameFromText(raw) {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text) return null;

  const arIdx = text.lastIndexOf("بواسطة");
  if (arIdx !== -1) {
    const after = text.slice(arIdx + "بواسطة".length).trim();
    const fromAr = lastNameToken(after.split(/\s+/).filter(Boolean));
    if (fromAr) return fromAr;
  }

  const shared = text.match(/\b(?:shared\s+)?by\s+([^\n]+)$/i);
  if (shared) {
    const fromEn = lastNameToken(shared[1].trim().split(/\s+/).filter(Boolean));
    if (fromEn) return fromEn;
  }

  return null;
}

function extractAccountNameFromHelpJson(json) {
  if (!json || typeof json !== "object") return null;
  const data = json.data || json.mp_help_detail || json;
  const extend = data.mp_help_master_help_extend || {};
  const keys = [
    "char_name",
    "character_name",
    "role_name",
    "nick_name",
    "nickname",
    "user_name",
    "username",
    "player_name",
    "sharer_name",
    "name",
  ];
  for (const obj of [extend, data, json]) {
    if (!obj || typeof obj !== "object") continue;
    for (const key of keys) {
      const value = obj[key];
      if (value != null && String(value).trim()) {
        const cleaned = cleanSharerName(value);
        if (cleaned) return cleaned;
      }
    }
  }
  return null;
}

module.exports = {
  cleanSharerName,
  extractSharerNameFromText,
  extractAccountNameFromHelpJson,
};
