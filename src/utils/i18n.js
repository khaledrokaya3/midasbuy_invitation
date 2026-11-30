const { getDatabase } = require("../database/db");

const languageCache = new Map();

// Unicode bidi controls (Telegram has no dir= attribute on messages)
const RLM = "\u200F"; // Right-to-Left Mark — set paragraph/line as RTL
const LRM = "\u200E"; // Left-to-Right Mark — keep following LTR run stable
const LRI = "\u2066"; // Left-to-Right Isolate
const PDI = "\u2069"; // Pop Directional Isolate

// Invisible marks that must never sit inside <code> (tap-to-copy includes them)
const BIDI_MARKS_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const RTL_LANGS = new Set(["ar", "ur"]);

async function getUserLanguage(telegramId) {
  if (languageCache.has(telegramId)) {
    return languageCache.get(telegramId);
  }

  try {
    const db = getDatabase();
    const user = await db.one(
      "SELECT language FROM users WHERE telegram_id = ?",
      [telegramId],
    );
    const lang = user?.language || "en";
    languageCache.set(telegramId, lang);
    return lang;
  } catch (error) {
    return "en";
  }
}

function setLanguageCache(telegramId, lang) {
  languageCache.set(telegramId, lang);
}

function clearLanguageCache(telegramId) {
  languageCache.delete(telegramId);
}

function loadLocale(lang = "en") {
  try {
    const localeFile = require(`../locales/${lang}.json`);
    return localeFile;
  } catch (error) {
    return require("../locales/en.json");
  }
}

function isRtlLang(lang) {
  return RTL_LANGS.has(lang);
}

function stripBidiMarks(value) {
  return String(value ?? "").replace(BIDI_MARKS_RE, "");
}

/**
 * Isolate an LTR value (numbers, English text, prices, URLs) in surrounding
 * Arabic/Urdu so digits/Latin do not visually reverse.
 * Do NOT use this for tap-to-copy <code> content — marks get copied.
 */
function ltrIsolate(value) {
  const text = stripBidiMarks(value);
  if (!text) return text;
  return `${LRI}${text}${PDI}`;
}

/**
 * True when {varKey} appears inside a <code>...</code> block in the template.
 * Those values must stay clean for Telegram tap-to-copy.
 */
function isPlaceholderInsideCode(template, varKey) {
  const re = new RegExp(
    `<code[^>]*>[\\s\\S]*?\\{${varKey}\\}[\\s\\S]*?<\\/code>`,
    "i",
  );
  return re.test(template);
}

/**
 * Force each non-empty line to start as RTL so Telegram does not flip
 * lines that begin with emoji/numbers/Latin.
 */
function applyRtlLayout(message) {
  return String(message)
    .split("\n")
    .map((line) => {
      if (!line) return line;
      // Avoid stacking marks if already present
      if (line.startsWith(RLM)) return line;
      return RLM + line;
    })
    .join("\n");
}

/**
 * Keep <code> blocks visually LTR in RTL messages WITHOUT putting marks
 * inside the copyable entity (LRM sits just before the tag).
 */
function stabilizeCodeBlocksForRtl(message) {
  return String(message).replace(/<code\b/gi, `${LRM}<code`);
}

function applyVars(template, vars, { isolateLtr = false } = {}) {
  let message = template;
  for (const [varKey, varValue] of Object.entries(vars || {})) {
    const raw = stripBidiMarks(varValue);
    const insideCode = isPlaceholderInsideCode(template, varKey);
    // Never wrap <code> values — Telegram copies LRI/PDI with the text
    const replacement =
      isolateLtr && !insideCode ? ltrIsolate(raw) : raw;
    message = message.replace(
      new RegExp(`\\{${varKey}\\}`, "g"),
      () => replacement,
    );
  }
  return message;
}

function tLang(lang, key, vars = {}) {
  try {
    const resolvedLang = lang || "en";
    const locale = loadLocale(resolvedLang);
    const template = locale[key] || key;
    const rtl = isRtlLang(resolvedLang);

    let message = applyVars(template, vars, { isolateLtr: rtl });

    if (rtl) {
      message = stabilizeCodeBlocksForRtl(message);
      message = applyRtlLayout(message);
    }

    return message;
  } catch (error) {
    console.error("i18n error:", error.message);
    return key;
  }
}

async function t(telegramId, key, vars = {}) {
  try {
    const lang = await getUserLanguage(telegramId);
    return tLang(lang, key, vars);
  } catch (error) {
    console.error("i18n error:", error.message);
    return key;
  }
}

// tSync: synchronous translation for keyboard labels and button matching.
// NO RTL/bidi marks — Telegram may strip them from msg.text when the user
// taps a reply keyboard button, which would break label matching.
function tSync(lang, key, vars = {}) {
  try {
    const locale = loadLocale(lang);
    const template = locale[key] || key;
    return applyVars(template, vars, { isolateLtr: false });
  } catch (error) {
    console.error("i18n error:", error.message);
    return key;
  }
}

module.exports = {
  t,
  tLang,
  tSync,
  getUserLanguage,
  setLanguageCache,
  clearLanguageCache,
  loadLocale,
  isRtlLang,
  ltrIsolate,
  stripBidiMarks,
  applyRtlLayout,
  RLM,
  LRM,
  LRI,
  PDI,
};
