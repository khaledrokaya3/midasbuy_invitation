/**
 * Shared infinity access: permanent flag, VIP, or timed infinity package.
 */

function parseDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const raw = String(value);
  if (raw.endsWith("Z")) {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(
    raw.replace(" ", "T") + (raw.includes("T") || raw.includes("Z") ? "" : "Z"),
  );
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * @param {{ infinite_links?: any, is_vip?: any, infinite_links_until?: any }} user
 * @param {Date} [now]
 */
function getInfiniteAccess(user, now = new Date()) {
  const permanent = Number(user?.infinite_links || 0) === 1;
  const vip = Number(user?.is_vip || 0) === 1;
  const until = parseDate(user?.infinite_links_until);
  const timedActive = Boolean(until && until > now);

  return {
    permanent,
    vip,
    timedActive,
    until: timedActive ? until : null,
    infinite: permanent || vip || timedActive,
  };
}

/**
 * Clear expired timed infinity on the user row so later reads stay paid-only.
 * @returns {Promise<object>} refreshed access after optional clear
 */
async function clearExpiredTimedInfinity(db, userId, userRow = null) {
  let user = userRow;
  if (!user) {
    user = await db.one(
      "SELECT infinite_links, is_vip, infinite_links_until FROM users WHERE id = ?",
      [userId],
    );
  }
  const access = getInfiniteAccess(user);
  if (user?.infinite_links_until && !access.timedActive) {
    try {
      await db.exec(
        `UPDATE users
         SET infinite_links_until = NULL
         WHERE id = ?
           AND infinite_links_until IS NOT NULL
           AND infinite_links_until <= SYSUTCDATETIME()`,
        [userId],
      );
    } catch (_) {
      /* ignore */
    }
    return getInfiniteAccess({
      ...user,
      infinite_links_until: null,
    });
  }
  return access;
}

function formatInfiniteDisplay(access) {
  if (!access?.infinite) return null;
  if (access.permanent || access.vip) return "♾️";
  if (access.until) {
    const iso = access.until
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d{3}Z$/, " UTC");
    return `♾️ until ${iso}`;
  }
  return "♾️";
}

module.exports = {
  parseDate,
  getInfiniteAccess,
  clearExpiredTimedInfinity,
  formatInfiniteDisplay,
};
