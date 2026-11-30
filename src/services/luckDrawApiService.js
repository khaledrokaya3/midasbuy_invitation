const logger = require("../utils/logger");
const {
  QUERY_LUCK_COUPON_API_URL,
  LUCK_DRAW_EXEC_API_URL,
  LUCK_DRAW_SUB_ACTIVITY_ID,
  UC_COLLECT_MAX_COUPONS,
  MP_ACTIVITY_ID,
  LUCK_DRAW_EXEC_GAP_MIN_MS,
  LUCK_DRAW_EXEC_GAP_MAX_MS,
} = require("../utils/constants");
const { buildLoginCheckHeader } = require("./slaveHelpApiService");

const RESULT = {
  OK: "ok",
  SESSION_EXPIRED: "session_expired",
  FAIL: "fail",
  NETWORK_ERROR: "network_error",
};

function classifyResultCode(resultCode) {
  const code = String(resultCode ?? "");
  if (code === "0") return RESULT.OK;
  if (code === "1018") return RESULT.SESSION_EXPIRED;
  return RESULT.FAIL;
}

function commonHeaders(account) {
  return {
    accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "x-tencent-login-check": buildLoginCheckHeader(account),
    Origin: "https://www.midasbuy.com",
    Referer: "https://www.midasbuy.com/",
    "Accept-Language": "en-US,en;q=0.9",
  };
}

function metaData(account, customer) {
  const zoneid = String(account.zoneid || "1");
  return {
    ori_zoneid: zoneid,
    client_ver: "android",
    server_id: zoneid,
    role_id: "",
    muid: String(account.midas_uid || ""),
    player_id: String(customer.playerId || ""),
    pf: "false.",
  };
}

function makeTradeNo() {
  const ts = Date.now();
  const rand = Math.floor(100000 + Math.random() * 900000);
  return `trade-${ts}-${rand}`;
}

function jitterMs() {
  const min = LUCK_DRAW_EXEC_GAP_MIN_MS;
  const max = Math.max(min, LUCK_DRAW_EXEC_GAP_MAX_MS);
  return min + Math.floor(Math.random() * (max - min + 1));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseUcFromProductId(productId) {
  const m = String(productId || "").match(/^(\d+)_coins_gift$/i);
  return m ? Number(m[1]) : 0;
}

function collectCouponsFromQueryJson(json, mpSubActivityId) {
  const dataCoupons =
    json?.data?.mp_luck_draw_coupons ||
    json?.mp_luck_draw_query_coupon_reply?.mp_luck_draw_coupons ||
    [];
  const out = [];
  for (const coupon of dataCoupons) {
    const codeId = coupon?.mp_luck_draw_coupon_code_id;
    if (!codeId) continue;
    const num = Number(coupon.mp_luck_draw_coupon_code_id_num || 1) || 1;
    out.push({
      codeId: String(codeId),
      codeIdNum: num,
      mpSubActivityId,
    });
  }
  return out;
}

function sumUcFromExecJson(json) {
  let total = 0;
  const awardGroups =
    json?.data?.mp_luck_draw_awards ||
    json?.mp_luck_draw_exec_reply?.mp_luck_draw_awards ||
    [];
  for (const group of awardGroups) {
    const awards = group?.mp_luck_draw_cur_pool_awards || [];
    for (const award of awards) {
      total += parseUcFromProductId(award?.product_id);
    }
  }
  if (total > 0) return total;

  const detail =
    json?.data?.mp_luck_draw_award_detail ||
    json?.mp_luck_draw_exec_reply?.mp_luck_draw_award_detail ||
    {};
  for (const productId of Object.keys(detail)) {
    total += parseUcFromProductId(productId);
  }
  return total;
}

async function postJson(url, account, body, label) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: commonHeaders(account),
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) {
      logger.warn(
        "LUCK_DRAW",
        `${label} HTTP ${res.status} account #${account.id}: ${JSON.stringify(json)?.slice(0, 200)}`,
      );
      return {
        ok: false,
        reason: RESULT.NETWORK_ERROR,
        httpStatus: res.status,
        result_code: json?.result_code,
        result_info: json?.result_info,
        raw: json,
      };
    }
    const kind = classifyResultCode(json.result_code);
    if (kind !== RESULT.OK) {
      return {
        ok: false,
        reason: kind,
        httpStatus: res.status,
        result_code: json.result_code,
        result_info: json.result_info,
        raw: json,
      };
    }
    return {
      ok: true,
      raw: json,
      httpStatus: res.status,
      result_code: json.result_code,
      result_info: json.result_info,
    };
  } catch (error) {
    logger.warn(
      "LUCK_DRAW",
      `${label} network error account #${account.id}: ${error.message}`,
    );
    return { ok: false, reason: RESULT.NETWORK_ERROR, error };
  }
}

async function queryLuckCoupon(account, customer, mpSubActivityId) {
  const offerId = String(account.midas_appid || "1450015065");
  const body = {
    mp_activity_id: MP_ACTIVITY_ID,
    mp_sub_activity_id: mpSubActivityId,
    mp_app_id: offerId,
    user_id: String(customer.userId || ""),
    user_id_type: "hy_gameid",
    mp_luck_draw_meta_data: metaData(account, customer),
  };
  const result = await postJson(
    QUERY_LUCK_COUPON_API_URL,
    account,
    body,
    "QueryLuckCoupon",
  );
  if (!result.ok) return result;
  return {
    ok: true,
    coupons: collectCouponsFromQueryJson(result.raw, mpSubActivityId),
    raw: result.raw,
  };
}

async function queryAllLuckCoupons(account, customer) {
  const result = await queryLuckCoupon(
    account,
    customer,
    LUCK_DRAW_SUB_ACTIVITY_ID,
  );
  if (!result.ok) return result;
  return { ok: true, coupons: result.coupons || [] };
}

async function luckDrawExec(account, customer, coupon) {
  const offerId = String(account.midas_appid || "1450015065");
  const body = {
    mp_activity_id: MP_ACTIVITY_ID,
    mp_app_id: offerId,
    mp_sub_activity_id: coupon.mpSubActivityId,
    user_id: String(customer.userId || ""),
    user_id_type: "hy_gameid",
    mp_activity_trade_no: makeTradeNo(),
    mp_luck_draw_draw_num: 1,
    mp_luck_draw_coupon_code_id_map: {
      [coupon.codeId]: coupon.codeIdNum,
    },
    mp_luck_draw_pool_id: "*",
    mp_luck_draw_meta_data: {
      ...metaData(account, customer),
      midasbuy_web_help_id: String(customer.mpHelpId || ""),
      midasbuy_web_use_coupon_id: coupon.codeId,
    },
  };
  const result = await postJson(
    LUCK_DRAW_EXEC_API_URL,
    account,
    body,
    "LuckDrawExec",
  );
  if (!result.ok) return { ...result, uc: 0 };
  return {
    ok: true,
    uc: sumUcFromExecJson(result.raw),
    raw: result.raw,
    httpStatus: result.httpStatus,
    result_code: result.result_code,
    result_info: result.result_info,
  };
}

function logCouponCollect(queueId, account, coupon, drawn, index, total) {
  const httpStatus = drawn.httpStatus || "ERR";
  const responseCode = drawn.result_code ?? drawn.reason ?? "unknown";
  const responseInfo = drawn.result_info ? ` ${drawn.result_info}` : "";
  const uc = Number(drawn.uc || 0);
  const couponId = coupon?.codeId || "?";
  const qty = coupon?.codeIdNum || 1;
  logger.info(
    "UC_COLLECT",
    `Link #${queueId || "?"} | account #${account.id} | HTTP ${httpStatus} | ${responseCode}${responseInfo} | coupon ${couponId} x${qty} | +${uc} UC | ${index}/${total}`,
  );
}

async function collectAllCoupons(account, customer, coupons, { queueId } = {}) {
  let batchUc = 0;
  let okCount = 0;
  let failCount = 0;
  let couponCount = 0;
  const maxCoupons = Math.max(1, Number(UC_COLLECT_MAX_COUPONS) || 5);
  const toCollect = [];
  let planned = 0;
  for (const coupon of coupons || []) {
    if (planned >= maxCoupons) break;
    const qty = Math.max(1, Number(coupon.codeIdNum || 1) || 1);
    const take = Math.min(qty, maxCoupons - planned);
    toCollect.push({ ...coupon, codeIdNum: take });
    planned += take;
  }
  const total = toCollect.length;
  for (let i = 0; i < toCollect.length; i++) {
    const coupon = toCollect[i];
    const drawn = await luckDrawExec(account, customer, coupon);
    logCouponCollect(queueId, account, coupon, drawn, i + 1, total);
    if (drawn.ok) {
      batchUc += Number(drawn.uc || 0);
      okCount += 1;
      couponCount += Number(coupon.codeIdNum || 1);
    } else {
      failCount += 1;
      if (drawn.reason === RESULT.SESSION_EXPIRED) {
        return {
          ok: false,
          reason: RESULT.SESSION_EXPIRED,
          batchUc,
          okCount,
          failCount,
          couponCount,
        };
      }
    }
    if (i < toCollect.length - 1) {
      const gap = jitterMs();
      if (gap > 0) await sleep(gap);
    }
  }
  return {
    ok: failCount === 0 || okCount > 0,
    reason: okCount > 0 ? RESULT.OK : RESULT.FAIL,
    batchUc,
    okCount,
    failCount,
    couponCount,
  };
}

module.exports = {
  RESULT,
  parseUcFromProductId,
  makeTradeNo,
  queryLuckCoupon,
  queryAllLuckCoupons,
  luckDrawExec,
  collectAllCoupons,
  collectCouponsFromQueryJson,
};
