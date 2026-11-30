const settingsService = require("../services/settingsService");
const { getDatabase } = require("../database/db");
const logger = require("./logger");
const { LinkQueueStatuses } = require("./constants");

function parseSettingDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const raw = String(value);
  if (raw.endsWith("Z")) {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return new Date(String(raw).replace(" ", "T") + "Z");
}

let endingExpiredTrial = false;
let endInFlight = null;
/** @type {null | ((info: { reason: string }) => Promise<void>)} */
let trialEndedListener = null;

function setTrialEndedListener(fn) {
  trialEndedListener = typeof fn === "function" ? fn : null;
}

async function notifyTrialEnded(reason) {
  if (!trialEndedListener) return;
  try {
    await trialEndedListener({ reason: String(reason || "ended") });
  } catch (error) {
    logger.error(
      "FREE_TRIAL",
      `trial ended notify failed: ${error.message}`,
    );
  }
}

/**
 * Create a durable free-trial run row and store its id in settings.
 * @returns {Promise<number|null>} run id
 */
async function startFreeTrialRun({ startedAt, endsAt, linkLimit }) {
  const db = getDatabase();
  const startedAtString =
    startedAt instanceof Date ? startedAt.toISOString() : String(startedAt);
  const endsAtString =
    endsAt instanceof Date ? endsAt.toISOString() : String(endsAt);

  const insert = await db.exec(
    `INSERT INTO free_trial_runs (started_at, ends_at, link_limit)
     VALUES (?, ?, ?)`,
    [startedAtString, endsAtString, Number(linkLimit) || 0],
  );
  let runId = Number(insert?.lastInsertRowid || 0);
  if (!runId) {
    const row = await db.one(
      `SELECT TOP 1 id FROM free_trial_runs
       WHERE started_at = ?
       ORDER BY id DESC`,
      [startedAtString],
    );
    runId = Number(row?.id || 0);
  }
  if (runId) {
    await settingsService.setSetting("free_trial_run_id", String(runId));
  }
  return runId || null;
}

async function getCurrentFreeTrialRunId() {
  try {
    const raw = await settingsService.getSetting("free_trial_run_id");
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (_) {
    return null;
  }
}

/**
 * Disable free trial settings and close the current run record.
 * Keep free_trial_link / free_trial_run_id on queue rows for full history export.
 */
async function endFreeTrialNow({ reason = "ended", notify = true } = {}) {
  if (endInFlight) {
    await endInFlight.catch(() => {});
    return { closed: false, runId: null };
  }

  let result = { closed: false, runId: null };
  endInFlight = (async () => {
    const enabled = await settingsService.getSetting("free_trial_enabled");
    const wasEnabled = enabled === "1";

    const db = getDatabase();
    try {
      await db.exec("UPDATE free_trial SET active = 0");
    } catch (_) {
      /* ignore */
    }

    const runId = await getCurrentFreeTrialRunId();
    if (runId) {
      try {
        await db.exec(
          `UPDATE free_trial_runs
           SET ended_at = ?, ended_reason = ?
           WHERE id = ? AND ended_at IS NULL`,
          [new Date().toISOString(), String(reason || "ended"), runId],
        );
      } catch (error) {
        logger.warn("FREE_TRIAL", `close run ${runId} warn: ${error.message}`);
      }
    }

    await settingsService.setSetting("free_trial_enabled", "0");
    await settingsService.setSetting("free_trial_expiry", null);
    await settingsService.setSetting("free_trial_started_at", null);
    await settingsService.setSetting("free_trial_run_id", null);

    try {
      await db.exec(
        `UPDATE link_queue
         SET free_trial_link = 1
         WHERE skip_decrement = 1
           AND COALESCE(free_trial_link, 0) = 0`,
      );
    } catch (_) {
      /* column may be missing briefly */
    }

    logger.info(
      "FREE_TRIAL",
      `Free trial ended (${reason}); runId=${runId || "n/a"} closed=${wasEnabled}`,
    );

    result = { closed: wasEnabled, runId };
    const shouldNotify =
      notify && wasEnabled && String(reason || "") !== "manual";
    if (shouldNotify) {
      notifyTrialEnded(reason).catch(() => {});
    }
  })();

  try {
    await endInFlight;
    return result;
  } finally {
    endInFlight = null;
  }
}

async function isTrialActive() {
  try {
    const enabled = await settingsService.getSetting("free_trial_enabled");
    if (enabled !== "1") return false;

    const expiry = await settingsService.getSetting("free_trial_expiry");
    if (!expiry) {
      if (!endingExpiredTrial) {
        endingExpiredTrial = true;
        endFreeTrialNow({ reason: "missing_expiry" })
          .catch((e) =>
            logger.error("FREE_TRIAL", `lazy end missing_expiry: ${e.message}`),
          )
          .finally(() => {
            endingExpiredTrial = false;
          });
      }
      return false;
    }

    const expiryDate = parseSettingDate(expiry);
    if (!expiryDate || Number.isNaN(expiryDate.getTime())) {
      if (!endingExpiredTrial) {
        endingExpiredTrial = true;
        endFreeTrialNow({ reason: "invalid_expiry" })
          .catch((e) =>
            logger.error("FREE_TRIAL", `lazy end invalid_expiry: ${e.message}`),
          )
          .finally(() => {
            endingExpiredTrial = false;
          });
      }
      return false;
    }

    if (expiryDate <= new Date()) {
      if (!endingExpiredTrial) {
        endingExpiredTrial = true;
        endFreeTrialNow({ reason: "expired" })
          .catch((e) =>
            logger.error("FREE_TRIAL", `lazy end expired: ${e.message}`),
          )
          .finally(() => {
            endingExpiredTrial = false;
          });
      }
      return false;
    }

    return true;
  } catch (error) {
    logger.error("FREE_TRIAL", `isTrialActive error: ${error.message}`);
    return false;
  }
}

async function getTrialLinkLimit() {
  try {
    const raw = await settingsService.getSetting("free_trial_links");
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (error) {
    logger.error("FREE_TRIAL", `getTrialLinkLimit error: ${error.message}`);
    return 0;
  }
}

async function getTrialStartedAt() {
  try {
    const raw = await settingsService.getSetting("free_trial_started_at");
    return parseSettingDate(raw);
  } catch (error) {
    logger.error("FREE_TRIAL", `getTrialStartedAt error: ${error.message}`);
    return null;
  }
}

/**
 * Count free-trial links for a user in the current trial run/window.
 */
async function getUserTrialUsage(userId) {
  try {
    if (!(await isTrialActive())) return 0;
    const startedAt = await getTrialStartedAt();
    if (!startedAt) return 0;

    const db = getDatabase();
    const statuses = [
      LinkQueueStatuses.PENDING,
      LinkQueueStatuses.PROCESSING,
      LinkQueueStatuses.RETRYING,
      LinkQueueStatuses.PAUSED,
      LinkQueueStatuses.COMPLETED,
      LinkQueueStatuses.PARTIAL,
    ];
    const placeholders = statuses.map(() => "?").join(", ");
    const runId = await getCurrentFreeTrialRunId();

    let row;
    if (runId) {
      row = await db.one(
        `SELECT COUNT(*) as cnt
         FROM link_queue
         WHERE user_id = ?
           AND (
             free_trial_run_id = ?
             OR (
               free_trial_run_id IS NULL
               AND (COALESCE(free_trial_link, 0) = 1 OR skip_decrement = 1)
               AND created_at >= ?
             )
           )
           AND status IN (${placeholders})`,
        [userId, runId, startedAt.toISOString(), ...statuses],
      );
    } else {
      row = await db.one(
        `SELECT COUNT(*) as cnt
         FROM link_queue
         WHERE user_id = ?
           AND skip_decrement = 1
           AND created_at >= ?
           AND status IN (${placeholders})`,
        [userId, startedAt.toISOString(), ...statuses],
      );
    }
    return Number(row?.cnt || 0);
  } catch (error) {
    logger.error("FREE_TRIAL", `getUserTrialUsage error: ${error.message}`);
    return 0;
  }
}

async function canUserUseFreeTrial(userId) {
  try {
    if (!(await isTrialActive())) return false;
    const limit = await getTrialLinkLimit();
    if (limit <= 0) return false;
    const usage = await getUserTrialUsage(userId);
    return usage < limit;
  } catch (error) {
    logger.error("FREE_TRIAL", `canUserUseFreeTrial error: ${error.message}`);
    return false;
  }
}

async function getUserTrialAllowance(userId) {
  const active = await isTrialActive();
  if (!active) {
    return { active: false, limit: 0, used: 0, available: 0 };
  }
  const limit = await getTrialLinkLimit();
  const used = await getUserTrialUsage(userId);
  return {
    active: true,
    limit,
    used,
    available: Math.max(limit - used, 0),
  };
}

/**
 * All free-trial usage rows for a user across every past/current run.
 * Returns { created_at, free_trial_run_id }.
 */
async function getUserTrialUsageHistory(userId) {
  const uid = Number(userId);
  const id = Number.isFinite(uid) ? uid : userId;
  try {
    const db = getDatabase();
    return await db.all(
      `SELECT created_at, free_trial_run_id
       FROM link_queue
       WHERE user_id = ?
         AND (
           COALESCE(free_trial_link, 0) = 1
           OR skip_decrement = 1
           OR free_trial_run_id IS NOT NULL
         )
       ORDER BY created_at ASC`,
      [id],
    );
  } catch (error) {
    logger.error(
      "FREE_TRIAL",
      `getUserTrialUsageHistory error: ${error.message}`,
    );
    try {
      const db = getDatabase();
      return await db.all(
        `SELECT created_at, NULL as free_trial_run_id
         FROM link_queue
         WHERE user_id = ?
           AND skip_decrement = 1
         ORDER BY created_at ASC`,
        [id],
      );
    } catch (e2) {
      logger.error(
        "FREE_TRIAL",
        `getUserTrialUsageHistory fallback error: ${e2.message}`,
      );
      return [];
    }
  }
}

/**
 * Load free_trial_runs metadata for export section headers.
 */
async function getFreeTrialRunsByIds(runIds) {
  const ids = [...new Set((runIds || []).map((n) => Number(n)).filter((n) => n > 0))];
  if (!ids.length) return new Map();
  try {
    const db = getDatabase();
    const placeholders = ids.map(() => "?").join(", ");
    const rows = await db.all(
      `SELECT id, started_at, ends_at, ended_at, link_limit, ended_reason
       FROM free_trial_runs
       WHERE id IN (${placeholders})`,
      ids,
    );
    const map = new Map();
    for (const row of rows || []) {
      map.set(Number(row.id), row);
    }
    return map;
  } catch (error) {
    logger.warn("FREE_TRIAL", `getFreeTrialRunsByIds warn: ${error.message}`);
    return new Map();
  }
}

module.exports = {
  isTrialActive,
  getTrialLinkLimit,
  getTrialStartedAt,
  getUserTrialUsage,
  canUserUseFreeTrial,
  getUserTrialAllowance,
  getUserTrialUsageHistory,
  getFreeTrialRunsByIds,
  getCurrentFreeTrialRunId,
  startFreeTrialRun,
  endFreeTrialNow,
  setTrialEndedListener,
  parseSettingDate,
};
