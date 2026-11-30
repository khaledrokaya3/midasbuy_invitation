const logger = require("../utils/logger");
const {
  HELPINFO_API_URL,
  HELPINFO_LIST_API_URL,
  MP_SUB_ACTIVITY_ID,
  MP_ACTIVITY_ID,
  TARGET_SLAVE_HELPS,
} = require("../utils/constants");
const { buildLoginCheckHeader } = require("./slaveHelpApiService");
const {
  isHelpEventBelowMax,
  isHelpEventUnexpired,
  helpExpireUnixSeconds,
} = require("./shortLinkApiService");
const { extractAccountNameFromHelpJson, extractSharerNameFromText } = require("../utils/sharerName");

const RESULT = {
  OK: "ok",
  SESSION_EXPIRED: "session_expired",
  MP_HELP_ID_NOT_RESOLVED: "mp_help_id_not_resolved",
  HELPINFO_NOT_RECEIVED: "helpinfo_not_received",
  VISIT_FAIL: "visit_fail",
  NETWORK_ERROR: "network_error",
};

function decodeTokenPayload(token) {
  try {
    const normalized = String(token || "").replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + "=".repeat(padLen);
    const json = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function extractBetween(text, pattern) {
  const m = text.match(pattern);
  return m && m[1] ? m[1] : null;
}

async function resolveHelpMetaFromLink(linkUrl) {
  try {
    const res = await fetch(linkUrl, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        Referer: "https://www.midasbuy.com/",
      },
      redirect: "follow",
    });
    const html = await res.text().catch(() => "");
    const redirectUrl =
      extractBetween(html, /redirectUrl:\s*["']([^"']+)["']/) ||
      extractBetween(html, /"redirectUrl"\s*:\s*"([^"]+)"/) ||
      res.url;
    const fromData =
      extractBetween(html, /fromData:\s*["']([^"']+)["']/) ||
      extractBetween(html, /"fromData"\s*:\s*"([^"]+)"/);

    const decodedRedirect = decodeURIComponent(String(redirectUrl || ""));
    const tokenMatch = decodedRedirect.match(/[?#&]token=([^&#]+)/);
    const tokenPayload = decodeTokenPayload(tokenMatch ? tokenMatch[1] : "");
    const mpHelpId = tokenPayload?.id ? String(tokenPayload.id) : null;

    return {
      ok: Boolean(mpHelpId),
      mpHelpId,
      fromData: fromData ? String(fromData) : null,
      redirectUrl: decodedRedirect || String(redirectUrl || ""),
      accountName: extractSharerNameFromText(html),
    };
  } catch (error) {
    logger.warn("HELPINFO_API", `resolveHelpMetaFromLink failed: ${error.message}`);
    return { ok: false, mpHelpId: null, fromData: null, redirectUrl: null };
  }
}

function buildBody(account, mpHelpId, fromDataPf) {
  const zoneid = String(account.zoneid || "1");
  const offerId = String(account.midas_appid || "1450015065");
  const pfValue = fromDataPf || String(account.pf || "");
  return {
    mp_sub_activity_id: MP_SUB_ACTIVITY_ID,
    mp_help_id: String(mpHelpId),
    mp_activity_id: MP_ACTIVITY_ID,
    mp_app_id: offerId,
    user_id: String(account.openid || ""),
    user_id_type: "hy_gameid",
    mp_help_meta_data: {
      ori_zoneid: zoneid,
      client_ver: "android",
      server_id: zoneid,
      role_id: "",
      muid: String(account.midas_uid || ""),
      player_id: String(account.player_id || ""),
      ...(pfValue ? { pf: pfValue } : {}),
    },
  };
}

function classifyResultCode(resultCode) {
  const code = String(resultCode ?? "");
  if (code === "0") return RESULT.OK;
  if (code === "1018") return RESULT.SESSION_EXPIRED;
  return RESULT.VISIT_FAIL;
}

async function postHelpInfo(account, mpHelpId, fromData, { signal } = {}) {
  const headers = {
    "Content-Type": "application/json",
    "x-tencent-login-check": buildLoginCheckHeader(account),
    Origin: "https://www.midasbuy.com",
    Referer: "https://www.midasbuy.com/",
    "Accept-Language": "en-US,en;q=0.9",
  };
  const body = buildBody(account, mpHelpId, fromData);

  try {
    const res = await fetch(HELPINFO_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) {
      return {
        ok: false,
        reason: RESULT.NETWORK_ERROR,
        httpStatus: res.status,
        raw: json,
      };
    }

    const kind = classifyResultCode(json.result_code);
    if (kind !== RESULT.OK) {
      return {
        ok: false,
        reason: kind,
        result_code: json?.result_code,
        result_info: json?.result_info,
        raw: json,
      };
    }

    const data = json.data || json.mp_help_detail || {};
    const extend = data.mp_help_master_help_extend || {};
    const helpValueRaw = extend.help_value;
    const helpValue =
      helpValueRaw === undefined || helpValueRaw === null || helpValueRaw === ""
        ? null
        : Number(helpValueRaw);

    return {
      ok: true,
      helpInfo: json,
      mp_help_id: String(data.mp_help_id || mpHelpId),
      mp_help_count: Number(data.mp_help_count ?? 0),
      mp_help_count_max: Number(data.mp_help_count_max ?? TARGET_SLAVE_HELPS),
      customer_player_id: extend.player_id ? String(extend.player_id) : null,
      provide_openid: extend.provide_openid
        ? String(extend.provide_openid)
        : null,
      help_value: Number.isFinite(helpValue) ? helpValue : null,
      account_name: extractAccountNameFromHelpJson(json),
      fromData: fromData || null,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      return { ok: false, reason: RESULT.NETWORK_ERROR, aborted: true };
    }
    logger.warn("HELPINFO_API", `postHelpInfo network error: ${error.message}`);
    return { ok: false, reason: RESULT.NETWORK_ERROR, error };
  }
}

async function fetchHelpInfoFromLink(account, linkUrl, { signal } = {}) {
  const resolved = await resolveHelpMetaFromLink(linkUrl);
  if (!resolved.ok || !resolved.mpHelpId) {
    return { ok: false, reason: RESULT.MP_HELP_ID_NOT_RESOLVED };
  }

  const result = await postHelpInfo(
    account,
    resolved.mpHelpId,
    resolved.fromData,
    { signal },
  );
  if (result.ok) {
    result.fromData = resolved.fromData || null;
    if (!result.account_name && resolved.accountName) {
      result.account_name = resolved.accountName;
    }
  }
  return result;
}

/** Re-check progress when mp_help_id is already known (between SlaveHelp waves). */
async function fetchHelpInfoById(account, mpHelpId, { fromData = null, signal } = {}) {
  if (!mpHelpId) {
    return { ok: false, reason: RESULT.MP_HELP_ID_NOT_RESOLVED };
  }
  return postHelpInfo(account, mpHelpId, fromData, { signal });
}

function extractHelpList(json) {
  if (!json || typeof json !== "object") return [];
  const candidates = [
    json?.data?.mp_help_list,
    json?.mp_help_info_list_by_user_id_response_data?.mp_help_list,
    json?.data?.mp_help_info_list_by_user_id_response_data?.mp_help_list,
    json?.mp_help_list,
  ];
  for (const list of candidates) {
    if (Array.isArray(list)) return list;
  }
  for (const value of Object.values(json)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (Array.isArray(value.mp_help_list)) return value.mp_help_list;
  }
  return [];
}

function hasFetchableHelpEvent(helpList) {
  if (!Array.isArray(helpList)) return false;
  return helpList.some(
    (event) => isHelpEventBelowMax(event) && isHelpEventUnexpired(event),
  );
}

/**
 * List help events for the currently bound player (used by link-fetch gate).
 * Prefer calling from the activity page context so midas cookies are attached.
 */
async function fetchHelpInfoListByUserId(account, playerId, { signal, page } = {}) {
  if (!account?.session_token || !account?.openid) {
    return {
      ok: false,
      reason: RESULT.SESSION_EXPIRED,
      helpList: [],
      hasFetchable: false,
    };
  }

  const offerId = String(account.midas_appid || "1450015065");
  const zoneid = String(account.zoneid || "1");
  const boundPlayerId = String(playerId || account.player_id || "");
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    Origin: "https://www.midasbuy.com",
    Referer: "https://www.midasbuy.com/",
    "x-tencent-login-check": buildLoginCheckHeader(account),
  };
  // Node fetch has no browser cookie jar — send session_token explicitly.
  headers.Cookie = `session_token=${String(account.session_token)}; country=eg; select_country=eg`;

  const body = {
    mp_activity_id: MP_ACTIVITY_ID,
    mp_app_id: offerId,
    query_page_num: 1,
    query_page_size: 10,
    mp_sub_activity_id: MP_SUB_ACTIVITY_ID,
    user_id: String(account.openid || ""),
    user_id_type: "hy_gameid",
    meta_data: {
      ori_zoneid: zoneid,
      client_ver: "android",
      server_id: zoneid,
      role_id: "",
      muid: String(account.midas_uid || ""),
      player_id: boundPlayerId,
      pf: "false.",
    },
  };

  const summarize = (json, source) => {
    const helpList = extractHelpList(json);
    const preview = helpList.slice(0, 3).map((e) => ({
      id: e?.mp_help_id,
      count: e?.mp_help_count,
      max: e?.mp_help_count_max,
      expire: helpExpireUnixSeconds(e),
    }));
    logger.info(
      "HELPINFO_API",
      `HelpInfoListByUserId source=${source} code=${json?.result_code} ` +
        `openid=${String(account.openid || "").slice(0, 8)}… ` +
        `player=${boundPlayerId} muid=${account.midas_uid || "—"} ` +
        `list=${helpList.length} preview=${JSON.stringify(preview)} ` +
        `keys=${Object.keys(json || {}).join(",")}`,
    );
    if (!helpList.length) {
      // Full payload when empty — needed to debug schema / wrong binding.
      try {
        const raw = JSON.stringify(json);
        logger.warn(
          "HELPINFO_API",
          `HelpInfoList empty raw=${raw.slice(0, 1200)}`,
        );
      } catch (_) {}
    }
    return helpList;
  };

  const parseOkJson = (json, source) => {
    if (!json) {
      return {
        ok: false,
        reason: RESULT.HELPINFO_NOT_RECEIVED,
        helpList: [],
        hasFetchable: false,
      };
    }
    const code = String(json.result_code ?? "");
    if (code === "1018") {
      return {
        ok: false,
        reason: RESULT.SESSION_EXPIRED,
        helpList: [],
        hasFetchable: false,
        json,
      };
    }
    if (code !== "0") {
      logger.warn(
        "HELPINFO_API",
        `HelpInfoListByUserId result_code=${code} info=${json.result_info || ""} source=${source}`,
      );
      return {
        ok: false,
        reason: RESULT.HELPINFO_NOT_RECEIVED,
        helpList: [],
        hasFetchable: false,
        json,
      };
    }
    const helpList = summarize(json, source);
    return {
      ok: true,
      reason: RESULT.OK,
      helpList,
      hasFetchable: hasFetchableHelpEvent(helpList),
      json,
    };
  };

  // Node fetch with session cookie (headless-safe; SPA intercept is unreliable).
  try {
    const res = await fetch(HELPINFO_LIST_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const text = await res.text().catch(() => "");
    if (res.status === 567 || /id=statusCode|>567</i.test(text)) {
      logger.warn(
        "HELPINFO_API",
        "HelpInfoListByUserId blocked by EdgeOne HTTP 567",
      );
      return {
        ok: false,
        reason: RESULT.NETWORK_ERROR,
        helpList: [],
        hasFetchable: false,
        blocked: true,
      };
    }
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      logger.warn(
        "HELPINFO_API",
        `HelpInfoListByUserId non-JSON http=${res.status} body=${text.slice(0, 200)}`,
      );
      return {
        ok: false,
        reason: RESULT.HELPINFO_NOT_RECEIVED,
        helpList: [],
        hasFetchable: false,
      };
    }
    if (!res.ok) {
      logger.warn(
        "HELPINFO_API",
        `HelpInfoListByUserId http=${res.status} body=${JSON.stringify(json).slice(0, 400)}`,
      );
    }
    return parseOkJson(json, "node-fetch");
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    logger.warn(
      "HELPINFO_API",
      `HelpInfoListByUserId network error: ${error.message}`,
    );
    return {
      ok: false,
      reason: RESULT.NETWORK_ERROR,
      helpList: [],
      hasFetchable: false,
    };
  }
}

module.exports = {
  RESULT,
  fetchHelpInfoFromLink,
  fetchHelpInfoById,
  fetchHelpInfoListByUserId,
  extractHelpList,
  hasFetchableHelpEvent,
};
