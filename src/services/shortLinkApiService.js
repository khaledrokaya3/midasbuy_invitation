const crypto = require("crypto");
const logger = require("../utils/logger");
const { MP_ACTIVITY_ID } = require("../utils/constants");

const SHORT_LINK_API_URL =
  "https://www.midasbuy.com/frontend/api/midasbuy/v1/common/short_link";
const ACTIVITY_PATH = "/pagedoo-s/one";
const ACTIVITY_S = "1lroXYG0eYa";

const RESULT = {
  OK: "ok",
  NETWORK_ERROR: "network_error",
  BLOCKED: "blocked",
  FAIL: "fail",
};

function appendCopySuffix(shortLink) {
  const url = String(shortLink || "").trim();
  if (!url) return null;
  if (url.endsWith("_copy")) return url;
  return `${url}_copy`;
}

function encodeGuestToken({ mpHelpId, name, expireAt }) {
  const payload = {
    id: String(mpHelpId),
    name: String(name || "Player").slice(0, 32),
    expireAt: Number(expireAt) || Math.floor(Date.now() / 1000) + 172800,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

function ensureDeviceId(account) {
  const existing = String(account?.midas_device_id || "").trim();
  if (/^\d{20,40}$/.test(existing)) return existing;
  // Same shape as midasbuyDeviceId cookie values.
  let out = "";
  while (out.length < 32) out += String(Math.floor(Math.random() * 1e10));
  return out.slice(0, 32);
}

function buildFromParam(account, deviceId) {
  const muid = String(account.midas_uid || "");
  const openid = String(account.openid || "");
  const fingerprint = crypto
    .createHash("md5")
    .update(`${openid}:${muid}:${deviceId}`)
    .digest("hex");
  return `share.activity.{0}.${MP_ACTIVITY_ID}.${deviceId}#f_${fingerprint}#${muid}#${openid}`;
}

/**
 * Create a share short_link from an existing mp_help_id (no activity SPA).
 * Uses www.midasbuy.com (not pagedooapi) — avoids EdgeOne 567 that blocks headless XHR.
 */
async function createShortLinkFromHelp(account, { mpHelpId, characName, expireAt }) {
  if (!account?.session_token || !mpHelpId) {
    return { ok: false, reason: RESULT.FAIL };
  }

  const deviceId = ensureDeviceId(account);
  const token = encodeGuestToken({
    mpHelpId,
    name: characName,
    expireAt,
  });
  const body = {
    host: "https://www.midasbuy.com",
    path: ACTIVITY_PATH,
    hash: `#/pages/guest?token=${token}`,
    device_id: deviceId,
    req_params: {
      s: ACTIVITY_S,
      from: buildFromParam(account, deviceId),
    },
    ext_info: {
      title: "Midasbuy × PUBG Mobile! Share and get free UC!",
      type: "article",
      description: "Pay less, play more",
      imageUrl:
        "https://pagedoo.midasbuy.com/material/1450015065/2afbb24404035983119617c1964d5339.png",
    },
    pic_params: {
      title: "Midasbuy × PUBG Mobile! Share and get free UC!",
      subTitle: "Pay less, play more",
      brandLogo:
        "//pagedoo.midasbuy.com/material/1450015065/645f27d1ca6048194b9b2bba9f14b6f8.png",
      backgroundUrl:
        "//pagedoo.midasbuy.com/material/1450015065/2afbb24404035983119617c1964d5339.png",
    },
  };

  try {
    const res = await fetch(SHORT_LINK_API_URL, {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/json; charset=UTF-8",
        Origin: "https://www.midasbuy.com",
        Referer: `https://www.midasbuy.com${ACTIVITY_PATH}?s=${ACTIVITY_S}`,
        Cookie: `session_token=${account.session_token}; country=eg; select_country=eg; midasbuyDeviceId=${deviceId}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => "");
    if (res.status === 567 || /statusCode|>567</i.test(text)) {
      logger.warn("SHORT_LINK_API", `EdgeOne 567 blocked short_link`);
      return { ok: false, reason: RESULT.BLOCKED, httpStatus: 567 };
    }
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      logger.warn(
        "SHORT_LINK_API",
        `short_link non-JSON http=${res.status} body=${text.slice(0, 200)}`,
      );
      return { ok: false, reason: RESULT.NETWORK_ERROR, httpStatus: res.status };
    }
    const shortLink = appendCopySuffix(json?.short_link);
    if (!shortLink) {
      logger.warn(
        "SHORT_LINK_API",
        `short_link missing in response: ${text.slice(0, 300)}`,
      );
      return { ok: false, reason: RESULT.FAIL, raw: json };
    }
    logger.info("SHORT_LINK_API", `Created short_link ${shortLink}`);
    return { ok: true, shortLink, raw: json, deviceId };
  } catch (error) {
    logger.warn("SHORT_LINK_API", `network error: ${error.message}`);
    return { ok: false, reason: RESULT.NETWORK_ERROR, error };
  }
}

/**
 * Normalize mp_help_expire_time to unix seconds.
 * Values above 1e12 are treated as milliseconds.
 * Missing / invalid expire → null (caller may still accept the help).
 */
function helpExpireUnixSeconds(event) {
  const raw = event?.mp_help_expire_time ?? event?.expire_time ?? event?.expireAt;
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

/** True when expire is missing (unknown) or still in the future. */
function isHelpEventUnexpired(event, nowSec = Math.floor(Date.now() / 1000)) {
  const expireSec = helpExpireUnixSeconds(event);
  if (expireSec == null) return true;
  return expireSec > nowSec;
}

function isHelpEventBelowMax(event) {
  const count = Number(event?.mp_help_count ?? 0);
  const max = Number(event?.mp_help_count_max ?? 0);
  return Number.isFinite(count) && Number.isFinite(max) && count < max;
}

function pickFetchableHelpEvent(helpList) {
  if (!Array.isArray(helpList)) return null;
  return (
    helpList.find(
      (event) => isHelpEventBelowMax(event) && isHelpEventUnexpired(event),
    ) || null
  );
}

/** Unfinished helps that are past expire (looks like 0/15 but SlaveHelp returns 2041021). */
function hasOnlyExpiredUnfinishedHelps(helpList) {
  if (!Array.isArray(helpList) || !helpList.length) return false;
  const unfinished = helpList.filter(isHelpEventBelowMax);
  if (!unfinished.length) return false;
  return unfinished.every((event) => !isHelpEventUnexpired(event));
}

module.exports = {
  RESULT,
  SHORT_LINK_API_URL,
  appendCopySuffix,
  createShortLinkFromHelp,
  pickFetchableHelpEvent,
  hasOnlyExpiredUnfinishedHelps,
  isHelpEventUnexpired,
  isHelpEventBelowMax,
  helpExpireUnixSeconds,
  ensureDeviceId,
};
