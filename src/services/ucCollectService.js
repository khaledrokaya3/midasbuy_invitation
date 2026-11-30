const { getDatabase } = require("../database/db");
const logger = require("../utils/logger");
const helpInfoApi = require("./helpInfoApiService");
const luckDrawApi = require("./luckDrawApiService");
const { UC_COLLECT_STATUS } = require("../utils/constants");
const { cleanSharerName } = require("../utils/sharerName");

function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function persistHelpMeta(queueId, fields = {}) {
  if (!queueId) return;
  const db = getDatabase();
  const sets = [];
  const params = [];
  const mapping = [
    ["account_name", fields.accountName],
    ["provide_openid", fields.provideOpenid],
    ["customer_player_id", fields.customerPlayerId],
    ["mp_help_id", fields.mpHelpId],
  ];
  for (const [column, value] of mapping) {
    let next = value;
    if (column === "account_name") next = cleanSharerName(value);
    if (next != null && String(next).trim() !== "") {
      sets.push(`${column} = ?`);
      params.push(String(next));
    }
  }
  if (!sets.length) return;
  params.push(queueId);
  await db.exec(
    `UPDATE link_queue SET ${sets.join(", ")} WHERE id = ?`,
    params,
  );
}

async function loadQueueHelpMeta(queueId) {
  const db = getDatabase();
  const row = await db.one(
    `SELECT id, user_id, link_url, status, completed_visits, account_name,
            provide_openid, customer_player_id, mp_help_id,
            uc_collected, uc_collect_status
     FROM link_queue WHERE id = ?`,
    [queueId],
  );
  return row;
}

async function pickLuckDrawAccount(preferAccount, excludeIds = []) {
  if (
    preferAccount?.session_token &&
    preferAccount.midas_uid &&
    preferAccount.openid &&
    !excludeIds.map(String).includes(String(preferAccount.id))
  ) {
    return preferAccount;
  }
  const db = getDatabase();
  const exclude = excludeIds.map(String).filter(Boolean);
  const rows = await db.all(
    `SELECT TOP 8
       id, email, status, session_token, session_token_expires_at,
       midas_appid, openid, player_id, midas_uid, pf, zoneid
     FROM accounts
     WHERE status IN ('active', 'recovery')
       AND session_token IS NOT NULL
       AND session_token_expires_at > SYSUTCDATETIME()
       AND midas_uid IS NOT NULL AND LEN(midas_uid) > 0
       AND openid IS NOT NULL AND LEN(openid) > 0
     ORDER BY
       CASE WHEN status = 'active' THEN 0 ELSE 1 END,
       visit_fail_count ASC,
       id ASC`,
  );
  for (const row of rows || []) {
    if (exclude.includes(String(row.id))) continue;
    return row;
  }
  return null;
}

async function refreshCustomerFromHelpInfo(account, queueRow, existing) {
  const mpHelpId = existing.mpHelpId || queueRow?.mp_help_id;
  if (mpHelpId) {
    const byId = await helpInfoApi.fetchHelpInfoById(account, mpHelpId);
    if (byId.ok) return byId;
  }
  if (queueRow?.link_url) {
    return helpInfoApi.fetchHelpInfoFromLink(account, queueRow.link_url);
  }
  return { ok: false, reason: "NO_HELPINFO" };
}

function customerFromSources(helpInfo, queueRow, helpMeta) {
  return {
    userId:
      helpInfo?.provide_openid ||
      helpMeta?.provideOpenid ||
      queueRow?.provide_openid ||
      null,
    playerId:
      helpInfo?.customer_player_id ||
      helpMeta?.customerPlayerId ||
      queueRow?.customer_player_id ||
      null,
    mpHelpId:
      helpInfo?.mp_help_id ||
      helpMeta?.mpHelpId ||
      queueRow?.mp_help_id ||
      null,
    accountName:
      helpMeta?.accountName ||
      helpInfo?.account_name ||
      queueRow?.account_name ||
      null,
    helpValue: helpInfo?.help_value ?? helpMeta?.helpValue ?? null,
  };
}

async function claimCollectLock(queueId) {
  const db = getDatabase();
  const result = await db.exec(
    `UPDATE link_queue
     SET uc_collect_status = ?
     WHERE id = ?
       AND (uc_collect_status IS NULL
            OR uc_collect_status IN (?, ?))`,
    [
      UC_COLLECT_STATUS.COLLECTING,
      queueId,
      UC_COLLECT_STATUS.NONE,
      UC_COLLECT_STATUS.FAILED,
    ],
  );
  if (Number(result?.changes || 0) > 0) {
    return { ok: true };
  }
  const row = await db.one(
    "SELECT uc_collect_status FROM link_queue WHERE id = ?",
    [queueId],
  );
  if (!row) return { ok: false, reason: "NOT_FOUND" };
  if (row.uc_collect_status === UC_COLLECT_STATUS.COLLECTED) {
    return { ok: false, reason: "ALREADY_COLLECTED" };
  }
  if (row.uc_collect_status === UC_COLLECT_STATUS.COLLECTING) {
    return { ok: false, reason: "IN_PROGRESS" };
  }
  return { ok: false, reason: "LOCKED" };
}

async function setCollectStatus(queueId, status, batchUc = null) {
  const db = getDatabase();
  if (batchUc == null) {
    await db.exec(
      "UPDATE link_queue SET uc_collect_status = ? WHERE id = ?",
      [status, queueId],
    );
    return;
  }
  await db.exec(
    "UPDATE link_queue SET uc_collect_status = ?, uc_collected = ? WHERE id = ?",
    [status, toInt(batchUc), queueId],
  );
}

async function addUserUc(userId, amount) {
  const db = getDatabase();
  if (amount > 0) {
    await db.exec(
      "UPDATE users SET uc_balance = uc_balance + ? WHERE id = ?",
      [amount, userId],
    );
  }
  const row = await db.one("SELECT uc_balance FROM users WHERE id = ?", [
    userId,
  ]);
  return toInt(row?.uc_balance);
}

async function collectUcForQueue({
  queueId,
  userId,
  helpMeta = {},
  preferAccount = null,
} = {}) {
  const db = getDatabase();
  const queueRow = await loadQueueHelpMeta(queueId);
  if (!queueRow) {
    return { ok: false, reason: "NOT_FOUND", batchUc: 0, totalUc: 0, couponCount: 0 };
  }
  const ownerId = userId || queueRow.user_id;

  if (queueRow.uc_collect_status === UC_COLLECT_STATUS.COLLECTED) {
    const user = await db.one("SELECT uc_balance FROM users WHERE id = ?", [
      ownerId,
    ]);
    return {
      ok: true,
      reason: "ALREADY_COLLECTED",
      already: true,
      batchUc: toInt(queueRow.uc_collected),
      totalUc: toInt(user?.uc_balance),
      couponCount: 0,
    };
  }

  const claim = await claimCollectLock(queueId);
  if (!claim.ok) {
    const user = await db.one("SELECT uc_balance FROM users WHERE id = ?", [
      ownerId,
    ]);
    return {
      ok: false,
      reason: claim.reason,
      already: claim.reason === "ALREADY_COLLECTED",
      batchUc: toInt(queueRow.uc_collected),
      totalUc: toInt(user?.uc_balance),
      couponCount: 0,
    };
  }

  const excludeIds = [];
  let lastReason = "NO_ACCOUNT";
  let customer = customerFromSources(null, queueRow, helpMeta);

  for (let attempt = 0; attempt < 2; attempt++) {
    const account = await pickLuckDrawAccount(preferAccount, excludeIds);
    if (!account) break;
    excludeIds.push(String(account.id));

    const helpInfo = await refreshCustomerFromHelpInfo(
      account,
      queueRow,
      customer,
    );
    if (helpInfo.ok) {
      customer = customerFromSources(helpInfo, queueRow, helpMeta);
      await persistHelpMeta(queueId, {
        accountName: customer.accountName,
        provideOpenid: customer.userId,
        customerPlayerId: customer.playerId,
        mpHelpId: customer.mpHelpId,
      });
    } else if (helpInfo.reason === helpInfoApi.RESULT.SESSION_EXPIRED) {
      lastReason = "SESSION_EXPIRED";
      continue;
    }

    if (!customer.userId || !customer.playerId || !customer.mpHelpId) {
      lastReason = "MISSING_CUSTOMER";
      continue;
    }

    const queried = await luckDrawApi.queryAllLuckCoupons(account, customer);
    if (!queried.ok) {
      lastReason = queried.reason || "QUERY_FAIL";
      if (queried.reason === luckDrawApi.RESULT.SESSION_EXPIRED) continue;
      break;
    }

    if (!queried.coupons.length) {
      lastReason = "NO_COUPONS";
      await setCollectStatus(queueId, UC_COLLECT_STATUS.FAILED, 0);
      const totalUc = await addUserUc(ownerId, 0);
      logger.info(
        "UC_COLLECT",
        `Link #${queueId}: QueryLuckCoupon returned 0 coupons`,
      );
      return {
        ok: false,
        reason: "NO_COUPONS",
        batchUc: 0,
        totalUc,
        couponCount: 0,
        failed: true,
      };
    }

    const drawn = await luckDrawApi.collectAllCoupons(
      account,
      customer,
      queried.coupons,
      { queueId },
    );
    if (drawn.reason === luckDrawApi.RESULT.SESSION_EXPIRED) {
      lastReason = "SESSION_EXPIRED";
      continue;
    }

    const batchUc = toInt(drawn.batchUc);
    if (!drawn.ok && batchUc <= 0) {
      lastReason = drawn.reason || "EXEC_FAIL";
      break;
    }

    const totalUc = await addUserUc(ownerId, batchUc);
    await setCollectStatus(queueId, UC_COLLECT_STATUS.COLLECTED, batchUc);
    logger.success(
      "UC_COLLECT",
      `Link #${queueId}: collected ${batchUc} UC (${drawn.okCount} ok / ${drawn.failCount} fail), user total=${totalUc}`,
    );
    return {
      ok: true,
      batchUc,
      totalUc,
      okCount: drawn.okCount,
      failCount: drawn.failCount,
      couponCount: Number(drawn.couponCount || drawn.okCount || 0),
      customer,
    };
  }

  await setCollectStatus(queueId, UC_COLLECT_STATUS.FAILED, 0);
  const totalUc = await addUserUc(ownerId, 0);
  logger.warn(
    "UC_COLLECT",
    `Link #${queueId}: collect failed (${lastReason})`,
  );
  return {
    ok: false,
    reason: lastReason,
    batchUc: 0,
    totalUc,
    couponCount: 0,
    failed: true,
  };
}

module.exports = {
  persistHelpMeta,
  loadQueueHelpMeta,
  collectUcForQueue,
  addUserUc,
};
