const crypto = require("crypto");
const logger = require("../utils/logger");
const {
  SLAVEHELP_API_URL,
  MP_SUB_ACTIVITY_ID,
  MP_ACTIVITY_ID,
  MIDAS_PLATFORM_APPID,
  SLAVEHELP_JITTER_MIN_MS,
  SLAVEHELP_JITTER_MAX_MS,
} = require("../utils/constants");

const RESULT = {
  OK: "ok",
  HELP_MAX: "help_max",
  HELP_LIMIT_TODAY: "help_limit_today",
  HELP_EXPIRED: "help_expired",
  SESSION_EXPIRED: "session_expired",
  VISIT_FAIL: "visit_fail",
  NETWORK_ERROR: "network_error",
};

function classifyResultCode(resultCode) {
  const code = String(resultCode ?? "");
  if (code === "0") return RESULT.OK;
  if (code === "2041020") return RESULT.HELP_MAX;
  if (code === "2041021") return RESULT.HELP_EXPIRED;
  if (code === "2041026") return RESULT.HELP_LIMIT_TODAY;
  if (code === "1018") return RESULT.SESSION_EXPIRED;
  return RESULT.VISIT_FAIL;
}

function buildLoginCheckHeader(account) {
  const openid = String(account.openid || "");
  const token = String(account.session_token || "");
  const pf = String(account.pf || "mds_pc_browser-v3-android-midasweb-midasbuy");
  const offerId = String(account.midas_appid || "1450015065");
  return JSON.stringify({
    accountType: "midasbuy",
    appid: MIDAS_PLATFORM_APPID,
    endpoint_type: "mpgo_activity",
    offer_id: offerId,
    openid,
    openkey: "nokey",
    pf,
    session_id: "hy_gameid",
    session_type: "st_dummy",
    token,
    userType: "hy_gameid",
  });
}

function buildBody(account, mpHelpId, fromDataPf) {
  const zoneid = String(account.zoneid || "1");
  const offerId = String(account.midas_appid || "1450015065");
  const pfValue = fromDataPf || String(account.pf || "");
  return {
    mp_help_id: String(mpHelpId),
    mp_activity_trade_no: crypto.randomUUID(),
    mp_help_meta_data: {
      ori_zoneid: zoneid,
      client_ver: "android",
      server_id: zoneid,
      role_id: "",
      muid: String(account.midas_uid || ""),
      player_id: String(account.player_id || ""),
      ...(pfValue ? { pf: pfValue } : {}),
    },
    mp_sub_activity_id: MP_SUB_ACTIVITY_ID,
    mp_activity_id: MP_ACTIVITY_ID,
    mp_app_id: offerId,
    user_id: String(account.openid || ""),
    user_id_type: "hy_gameid",
  };
}

function jitterMs() {
  const min = SLAVEHELP_JITTER_MIN_MS;
  const max = SLAVEHELP_JITTER_MAX_MS;
  return min + Math.floor(Math.random() * (max - min + 1));
}

/**
 * POST SlaveHelp once. Does not retry — caller handles retry-once.
 */
async function sendSlaveHelp(account, mpHelpId, { signal, fromDataPf } = {}) {
  const headers = {
    "Content-Type": "application/json",
    "x-tencent-login-check": buildLoginCheckHeader(account),
  };
  const body = buildBody(account, mpHelpId, fromDataPf);

  try {
    const res = await fetch(SLAVEHELP_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }

    if (!res.ok) {
      logger.warn(
        "SLAVEHELP_API",
        `HTTP ${res.status} for account #${account.id}: ${JSON.stringify(json)?.slice(0, 200)}`,
      );
      return {
        kind: RESULT.NETWORK_ERROR,
        httpStatus: res.status,
        result_code: json?.result_code,
        result_info: json?.result_info,
        raw: json,
      };
    }

    const kind = classifyResultCode(json?.result_code);
    return {
      kind,
      httpStatus: res.status,
      result_code: json?.result_code,
      result_info: json?.result_info,
      raw: json,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      return { kind: RESULT.NETWORK_ERROR, aborted: true, error };
    }
    logger.warn(
      "SLAVEHELP_API",
      `Network error for account #${account.id}: ${error.message}`,
    );
    return { kind: RESULT.NETWORK_ERROR, error };
  }
}

/**
 * Send with one network retry on same account.
 */
async function sendSlaveHelpWithRetry(account, mpHelpId, options = {}) {
  let result = await sendSlaveHelp(account, mpHelpId, options);
  if (result.kind === RESULT.NETWORK_ERROR && !result.aborted) {
    logger.info(
      "SLAVEHELP_API",
      `Retrying account #${account.id} after network error`,
    );
    result = await sendSlaveHelp(account, mpHelpId, options);
  }
  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  RESULT,
  classifyResultCode,
  buildLoginCheckHeader,
  buildBody,
  sendSlaveHelp,
  sendSlaveHelpWithRetry,
  jitterMs,
  sleep,
};
