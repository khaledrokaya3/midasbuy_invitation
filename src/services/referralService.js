const crypto = require("crypto");
const { getDatabase } = require("../database/db");
const { BLOCKED } = require("../utils/constants");
const logger = require("../utils/logger");
const { withKeyLock } = require("../utils/operationLock");

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const REFERRALS_PER_PAGE = 10;
const REWARDS_PER_PAGE = 10;
const NEW_USERS_PER_LINK = 3;
const POINTS_PER_CONVERSION = 100;
const LINKS_PER_POINTS_CONVERSION = 2;
const LINKS_PER_NEW_MILESTONE = 1;

function generateReferralCode() {
  let code = "";
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) {
    code += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  }
  return code;
}

/** Keep Latin codes visually stable inside Arabic/Urdu (RTL) messages. */
function ltrIsolate(text) {
  const { ltrIsolate: isolate } = require("../utils/i18n");
  return isolate(text);
}

/**
 * Normalize user-pasted codes: strip bidi/zero-width marks, extract from
 * deep links, keep alphanumeric only. RTL copy can reverse Latin runs.
 */
function normalizeReferralCodeInput(raw) {
  let s = String(raw || "");
  const fromLink = s.match(/[?&]start=([A-Za-z0-9]+)/i);
  if (fromLink) s = fromLink[1];
  s = s.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00A0]/g, "");
  s = s.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s;
}

// 0.01 USD = 1 point  →  1 USD = 100 points
function pointsFromUsd(amountUsd) {
  return Number(amountUsd || 0) * 100;
}

// 1 EGP = 1 point
function pointsFromEgp(amountEgp) {
  return Number(amountEgp || 0) * 1;
}

function progressToNext(current, period) {
  const rem = current % period;
  if (rem === 0 && current > 0) return period;
  return period - rem;
}

async function ensureReferralCode(userId) {
  const db = getDatabase();
  const user = await db.one("SELECT id, referral_code FROM users WHERE id = ?", [
    userId,
  ]);
  if (!user) return null;
  if (user.referral_code) return user.referral_code;

  for (let attempt = 0; attempt < 30; attempt++) {
    const code = generateReferralCode();
    try {
      const result = await db.exec(
        "UPDATE users SET referral_code = ? WHERE id = ? AND (referral_code IS NULL OR referral_code = '')",
        [code, userId],
      );
      if (result.changes) return code;
      const refreshed = await db.one(
        "SELECT referral_code FROM users WHERE id = ?",
        [userId],
      );
      if (refreshed?.referral_code) return refreshed.referral_code;
    } catch (error) {
      if (!String(error.message || "").includes("UNIQUE")) throw error;
    }
  }
  throw new Error("Failed to allocate referral code");
}

async function getUserByReferralCode(code) {
  const db = getDatabase();
  const normalized = normalizeReferralCodeInput(code);
  if (!normalized) return null;

  let user = await db.one("SELECT * FROM users WHERE referral_code = ?", [
    normalized,
  ]);
  // Arabic/RTL paste sometimes reverses the Latin code characters
  if (!user && normalized.length >= 6) {
    const reversed = [...normalized].reverse().join("");
    if (reversed !== normalized) {
      user = await db.one("SELECT * FROM users WHERE referral_code = ?", [
        reversed,
      ]);
    }
  }
  return user;
}

async function addFreeLinks(userId, links, bot = null) {
  if (!links || links <= 0) return;
  const db = getDatabase();
  const existing = await db.one(
    "SELECT id, remaining_links FROM user_packages WHERE user_id = ?",
    [userId],
  );
  if (existing) {
    await db.exec(
      "UPDATE user_packages SET remaining_links = remaining_links + ?, links_count = links_count + ? WHERE user_id = ?",
      [links, links, userId],
    );
  } else {
    await db.exec(
      "INSERT INTO user_packages (user_id, links_count, remaining_links, purchased_at) VALUES (?, ?, ?, ?)",
      [userId, links, links, new Date().toISOString()],
    );
  }

  if (bot) {
    try {
      const user = await db.one(
        "SELECT telegram_id, language FROM users WHERE id = ?",
        [userId],
      );
      if (user) {
        const pkg = await db.one(
          "SELECT remaining_links FROM user_packages WHERE user_id = ?",
          [userId],
        );
        const { t } = require("../utils/i18n");
        const msg = await t(user.telegram_id, "referral.reward_links_notify", {
          links: String(links),
          total: String(pkg?.remaining_links || links),
        });
        await bot.sendMessage(user.telegram_id, msg, { parse_mode: "HTML" });
      }
    } catch (error) {
      logger.warn(
        "REFERRAL",
        `Failed to notify free links for user ${userId}: ${error.message}`,
      );
    }
  }
}

/**
 * Convert as many 100-point chunks as possible into free links in one shot
 * (one DB credit + one Telegram notify) to avoid 429 on large purchases.
 */
async function convertPointsToLinks(partnerUserId, bot = null) {
  const db = getDatabase();
  const user = await db.one(
    "SELECT id, referral_points FROM users WHERE id = ?",
    [partnerUserId],
  );
  if (!user) return [];

  const pointsBefore = user.referral_points || 0;
  const conversions = Math.floor(pointsBefore / POINTS_PER_CONVERSION);
  if (conversions <= 0) return [];

  const pointsToDebit = conversions * POINTS_PER_CONVERSION;
  const linksToAward = conversions * LINKS_PER_POINTS_CONVERSION;

  const debit = await db.exec(
    "UPDATE users SET referral_points = referral_points - ? WHERE id = ? AND referral_points >= ?",
    [pointsToDebit, partnerUserId, pointsToDebit],
  );
  if (!debit.changes) return [];

  await addFreeLinks(partnerUserId, linksToAward, bot);

  const meta = JSON.stringify({
    points_before: pointsBefore,
    points_after: pointsBefore - pointsToDebit,
    threshold: POINTS_PER_CONVERSION,
    conversions,
    links_per_conversion: LINKS_PER_POINTS_CONVERSION,
  });
  await db.exec(
    "INSERT INTO referral_rewards (user_id, reward_type, links_awarded, meta_json, created_at) VALUES (?, ?, ?, ?, ?)",
    [
      partnerUserId,
      "points_conversion",
      linksToAward,
      meta,
      new Date().toISOString(),
    ],
  );

  return [linksToAward];
}

async function maybeAwardInviteMilestone(inviterUserId, bot = null) {
  const db = getDatabase();
  const inviter = await db.one(
    "SELECT id, referral_new_count FROM users WHERE id = ?",
    [inviterUserId],
  );
  if (!inviter) return null;

  const count = inviter.referral_new_count || 0;
  if (count <= 0 || count % NEW_USERS_PER_LINK !== 0) return null;

  await addFreeLinks(inviterUserId, LINKS_PER_NEW_MILESTONE, bot);
  const meta = JSON.stringify({
    new_count: count,
    milestone: NEW_USERS_PER_LINK,
  });
  await db.exec(
    "INSERT INTO referral_rewards (user_id, reward_type, links_awarded, meta_json, created_at) VALUES (?, ?, ?, ?, ?)",
    [
      inviterUserId,
      "new_users_milestone",
      LINKS_PER_NEW_MILESTONE,
      meta,
      new Date().toISOString(),
    ],
  );
  return { links: LINKS_PER_NEW_MILESTONE, newCount: count };
}

/**
 * Deep-link invitation only — does NOT set partner.
 */
async function createPendingInvitationFromStart(inviteeUserId, code) {
  return withKeyLock(`invite:bind:user:${inviteeUserId}`, async () => {
    const db = getDatabase();
    const invitee = await db.one("SELECT * FROM users WHERE id = ?", [
      inviteeUserId,
    ]);
    if (!invitee) return { ok: false, error: "user_not_found" };

    const inviter = await getUserByReferralCode(code);
    if (!inviter) return { ok: false, error: "code_not_found" };
    if (inviter.id === invitee.id) return { ok: false, error: "self" };
    if (inviter.approved === BLOCKED) {
      return { ok: false, error: "referrer_blocked" };
    }

    const existing = await db.one(
      "SELECT id, status FROM invitation_events WHERE invitee_user_id = ?",
      [inviteeUserId],
    );
    if (existing && (existing.status === "pending" || existing.status === "active")) {
      return { ok: false, error: "already_invited" };
    }

    await db.exec(
      "DELETE FROM invitation_events WHERE invitee_user_id = ? AND status = 'invalidated'",
      [inviteeUserId],
    );

    const now = new Date().toISOString();
    await db.exec(
      `INSERT INTO invitation_events (invitee_user_id, inviter_user_id, status, created_at)
       VALUES (?, ?, 'pending', ?)`,
      [inviteeUserId, inviter.id, now],
    );

    return { ok: true, inviter, status: "pending" };
  });
}

async function activateInvitationOnApprove(telegramId, bot = null) {
  return withKeyLock(`invite:activate:${telegramId}`, async () => {
    const db = getDatabase();
    const user = await db.one(
      "SELECT * FROM users WHERE telegram_id = ?",
      [String(telegramId)],
    );
    if (!user) return { ok: false, reason: "no_user" };

    const evt = await db.one(
      "SELECT * FROM invitation_events WHERE invitee_user_id = ?",
      [user.id],
    );
    if (!evt) return { ok: false, reason: "no_invitation" };
    if (evt.status === "active") return { ok: true, already: true };
    if (evt.status !== "pending") return { ok: false, reason: "invalid_status" };

    const inviter = await db.one("SELECT * FROM users WHERE id = ?", [
      evt.inviter_user_id,
    ]);
    if (!inviter) {
      await db.exec(
        "UPDATE invitation_events SET status = 'invalidated' WHERE id = ?",
        [evt.id],
      );
      return { ok: false, reason: "inviter_missing" };
    }

    const now = new Date().toISOString();
    await db.exec(
      "UPDATE invitation_events SET status = 'active', activated_at = ? WHERE id = ? AND status = 'pending'",
      [now, evt.id],
    );

    await db.exec(
      "UPDATE users SET referral_new_count = referral_new_count + 1 WHERE id = ?",
      [inviter.id],
    );
    const milestone = await maybeAwardInviteMilestone(inviter.id, bot);

    return { ok: true, inviter, milestone };
  });
}

async function invalidateInvitationOnDecline(telegramId) {
  const db = getDatabase();
  const user = await db.one(
    "SELECT * FROM users WHERE telegram_id = ?",
    [String(telegramId)],
  );
  if (!user) return;

  await db.exec(
    "UPDATE invitation_events SET status = 'invalidated' WHERE invitee_user_id = ? AND status = 'pending'",
    [user.id],
  );
}

/**
 * Enter code for mutual partnership (points). Never invitation credit.
 * Invitation relationship does NOT block this — inviter and invitee may
 * also become partners by both entering each other's codes.
 */
async function enterPartnerCode(telegramId, code) {
  return withKeyLock(`partner:bind:${telegramId}`, async () => {
    const db = getDatabase();
    const me = await db.one(
      "SELECT * FROM users WHERE telegram_id = ?",
      [String(telegramId)],
    );
    if (!me) return { ok: false, error: "user_not_found" };

    if (me.partner_user_id) {
      return { ok: false, error: "already_partnered" };
    }

    const target = await getUserByReferralCode(code);
    if (!target) return { ok: false, error: "code_not_found" };
    if (target.id === me.id) return { ok: false, error: "self" };
    if (target.approved === BLOCKED) {
      return { ok: false, error: "referrer_blocked" };
    }
    if (target.partner_user_id) {
      return { ok: false, error: "target_already_partnered" };
    }

    // Already pending with someone else
    if (
      me.partner_pending_user_id &&
      me.partner_pending_user_id !== target.id
    ) {
      return { ok: false, error: "pending_elsewhere" };
    }

    // Mutual complete: they already pending toward me
    if (target.partner_pending_user_id === me.id) {
      await db.exec(
        "UPDATE users SET partner_user_id = ?, partner_pending_user_id = NULL WHERE id = ?",
        [target.id, me.id],
      );
      await db.exec(
        "UPDATE users SET partner_user_id = ?, partner_pending_user_id = NULL WHERE id = ?",
        [me.id, target.id],
      );
      return {
        ok: true,
        status: "completed",
        me,
        partner: target,
      };
    }

    // Set my pending toward them
    await db.exec(
      "UPDATE users SET partner_pending_user_id = ? WHERE id = ? AND partner_user_id IS NULL",
      [target.id, me.id],
    );

    return {
      ok: true,
      status: "pending",
      me,
      partner: target,
    };
  });
}

async function awardPurchasePoints({
  buyerUserId,
  purchaseRecordId,
  usdAmount = 0,
  egpAmount = 0,
  bot = null,
}) {
  const db = getDatabase();
  const buyer = await db.one("SELECT * FROM users WHERE id = ?", [buyerUserId]);
  if (!buyer?.partner_user_id) return { ok: false, reason: "no_partner" };

  const points = pointsFromUsd(usdAmount) + pointsFromEgp(egpAmount);
  if (points <= 0) return { ok: false, reason: "zero_points" };

  const partnerId = buyer.partner_user_id;

  try {
    await db.exec(
      "INSERT INTO referral_point_ledger (referrer_user_id, source_user_id, purchase_record_id, egp_amount, usd_amount, points_added, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        partnerId,
        buyerUserId,
        purchaseRecordId,
        egpAmount || 0,
        usdAmount || 0,
        points,
        new Date().toISOString(),
      ],
    );
  } catch (error) {
    if (String(error.message || "").toLowerCase().includes("unique")) {
      return { ok: false, reason: "already_awarded" };
    }
    throw error;
  }

  await db.exec(
    "UPDATE users SET referral_points = referral_points + ? WHERE id = ?",
    [points, partnerId],
  );

  const conversions = await convertPointsToLinks(partnerId, bot);
  return { ok: true, points, conversions };
}

async function getReferralDashboard(telegramId) {
  const db = getDatabase();
  const user = await db.one(
    "SELECT * FROM users WHERE telegram_id = ?",
    [String(telegramId)],
  );
  if (!user) return null;

  const code = await ensureReferralCode(user.id);

  let partner = null;
  if (user.partner_user_id) {
    partner = await db.one(
      "SELECT id, username, full_name, referral_code, telegram_id FROM users WHERE id = ?",
      [user.partner_user_id],
    );
  }

  let pendingPartner = null;
  if (!partner && user.partner_pending_user_id) {
    pendingPartner = await db.one(
      "SELECT id, username, full_name, referral_code, telegram_id FROM users WHERE id = ?",
      [user.partner_pending_user_id],
    );
  }

  const inviteCount = await db.one(
    "SELECT COUNT(*) as count FROM invitation_events WHERE inviter_user_id = ? AND status = 'active'",
    [user.id],
  );

  const points = user.referral_points || 0;
  const newCount = user.referral_new_count || 0;

  return {
    user,
    code,
    partner,
    pendingPartner,
    points,
    pointsToNext: progressToNext(points, POINTS_PER_CONVERSION),
    newCount,
    newNeeded: progressToNext(newCount, NEW_USERS_PER_LINK),
    downlineCount: inviteCount?.count || 0,
    isPartnered: !!user.partner_user_id,
    canEnterCode: !user.partner_user_id,
  };
}

async function getDownlinePage(telegramId, page = 1) {
  const db = getDatabase();
  const user = await db.one(
    "SELECT id FROM users WHERE telegram_id = ?",
    [String(telegramId)],
  );
  if (!user) return { items: [], page: 1, totalPages: 1, total: 0 };

  const countRow = await db.one(
    "SELECT COUNT(*) as count FROM invitation_events WHERE inviter_user_id = ? AND status = 'active'",
    [user.id],
  );
  const total = countRow?.count || 0;
  const totalPages = Math.max(1, Math.ceil(total / REFERRALS_PER_PAGE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const offset = (safePage - 1) * REFERRALS_PER_PAGE;

  const items = await db.all(
    `SELECT u.full_name, u.username, u.telegram_id, u.referral_code,
            e.activated_at, e.created_at
     FROM invitation_events e
     JOIN users u ON u.id = e.invitee_user_id
     WHERE e.inviter_user_id = ? AND e.status = 'active'
     ORDER BY COALESCE(e.activated_at, e.created_at) DESC
     OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
    [user.id, offset, REFERRALS_PER_PAGE],
  );

  return { items: items || [], page: safePage, totalPages, total };
}

async function getRewardsPage(telegramId, page = 1) {
  const db = getDatabase();
  const user = await db.one(
    "SELECT id FROM users WHERE telegram_id = ?",
    [String(telegramId)],
  );
  if (!user) return { items: [], page: 1, totalPages: 1, total: 0 };

  const countRow = await db.one(
    "SELECT COUNT(*) as count FROM referral_rewards WHERE user_id = ?",
    [user.id],
  );
  const total = countRow?.count || 0;
  const totalPages = Math.max(1, Math.ceil(total / REWARDS_PER_PAGE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const offset = (safePage - 1) * REWARDS_PER_PAGE;

  const items = await db.all(
    `SELECT * FROM referral_rewards WHERE user_id = ?
     ORDER BY created_at DESC
     OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
    [user.id, offset, REWARDS_PER_PAGE],
  );

  return { items: items || [], page: safePage, totalPages, total };
}

async function buildDeepLink(bot, code) {
  let username = process.env.BOT_USERNAME || "";
  if (!username && bot) {
    try {
      const me = await bot.getMe();
      username = me.username || "";
    } catch (error) {
      logger.warn("REFERRAL", `getMe failed: ${error.message}`);
    }
  }
  username = String(username).replace(/^@/, "");
  if (!username) return null;
  return `https://t.me/${username}?start=${code}`;
}

async function getInvitationForUser(telegramId) {
  const db = getDatabase();
  const user = await db.one(
    "SELECT id FROM users WHERE telegram_id = ?",
    [String(telegramId)],
  );
  if (!user) return null;
  return db.one(
    `SELECT e.*, u.full_name as inviter_name, u.username as inviter_username, u.referral_code as inviter_code
     FROM invitation_events e
     JOIN users u ON u.id = e.inviter_user_id
     WHERE e.invitee_user_id = ? AND e.status IN ('pending', 'active')`,
    [user.id],
  );
}

module.exports = {
  generateReferralCode,
  ensureReferralCode,
  getUserByReferralCode,
  normalizeReferralCodeInput,
  ltrIsolate,
  createPendingInvitationFromStart,
  activateInvitationOnApprove,
  invalidateInvitationOnDecline,
  enterPartnerCode,
  awardPurchasePoints,
  getReferralDashboard,
  getDownlinePage,
  getRewardsPage,
  buildDeepLink,
  getInvitationForUser,
  pointsFromUsd,
  pointsFromEgp,
  progressToNext,
  NEW_USERS_PER_LINK,
  POINTS_PER_CONVERSION,
  LINKS_PER_POINTS_CONVERSION,
  REFERRALS_PER_PAGE,
  REWARDS_PER_PAGE,
};
