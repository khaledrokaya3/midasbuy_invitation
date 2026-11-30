const fsp = require("fs/promises");
const path = require("path");
const logger = require("../utils/logger");
const {
  SESSION_TOKEN_MAX_AGE_SEC,
  SESSION_TOKEN_TTL_BUFFER_SEC,
  ACCOUNT_USAGE_LIMIT,
} = require("../utils/constants");

function effectiveTokenTtlMs() {
  const sec = Math.max(
    60,
    SESSION_TOKEN_MAX_AGE_SEC - SESSION_TOKEN_TTL_BUFFER_SEC,
  );
  return sec * 1000;
}

function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * MSSQL-backed store for MidasBuy session_token cookies.
 * Generators write tokens; visit pool takes them for inject/replace.
 *
 * Persists on accounts.session_token (+ saved/expires timestamps).
 * Keeps an in-memory cache so sync has()/count() stay fast.
 *
 * Retention: keep active + recovery tokens until TTL / crash / no-APIs /
 * need_review. Only inject status=active AND usage_count < limit for visits.
 */
class SessionTokenStore {
  constructor() {
    /** @type {Map<string, { session_token: string, email?: string, savedAt: number, expiresAt: number }>} */
    this._tokens = new Map();
    this._lock = Promise.resolve();
    this._loaded = false;
    this._schemaReady = false;
    this._initPromise = null;
  }

  _db() {
    const { getDatabase } = require("../database/db");
    return getDatabase();
  }

  async init() {
    if (this._loaded) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._doInit();
    try {
      await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  async _doInit() {
    await this._ensureSchema();
    await this._purgeExpiredInDb();
    await this._loadFromDb();
    await this._importJsonIfPresent();
    this._loaded = true;
    logger.info(
      "TOKEN_STORE",
      `Loaded ${this._tokens.size} session token(s) from SQL Server`,
    );
    await this.purgeNeedReview();
  }

  async _ensureSchema() {
    if (this._schemaReady) return;
    const db = this._db();
    const columns = [
      { name: "session_token", type: "NVARCHAR(MAX) NULL" },
      { name: "session_token_saved_at", type: "DATETIME2 NULL" },
      { name: "session_token_expires_at", type: "DATETIME2 NULL" },
    ];
    for (const col of columns) {
      const exists = await db.one(
        `SELECT 1 AS ok FROM sys.columns
         WHERE object_id = OBJECT_ID('dbo.accounts') AND name = ?`,
        [col.name],
      );
      if (!exists) {
        await db.execQuiet(`ALTER TABLE dbo.accounts ADD ${col.name} ${col.type}`);
        logger.info("TOKEN_STORE", `Added accounts.${col.name}`);
      }
    }
    try {
      await db.execQuiet(`
        IF NOT EXISTS (
          SELECT 1 FROM sys.indexes
          WHERE name = N'idx_accounts_session_token_expires'
            AND object_id = OBJECT_ID(N'dbo.accounts')
        )
        CREATE INDEX idx_accounts_session_token_expires
          ON dbo.accounts(session_token_expires_at)
          WHERE session_token IS NOT NULL;
      `);
    } catch (error) {
      logger.warn("TOKEN_STORE", `Index ensure warn: ${error.message}`);
    }
    this._schemaReady = true;
  }

  _withLock(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.catch(() => {});
    return run;
  }

  async _purgeExpiredInDb() {
    const db = this._db();
    const ttlSec = Math.max(
      60,
      SESSION_TOKEN_MAX_AGE_SEC - SESSION_TOKEN_TTL_BUFFER_SEC,
    );
    const result = await db.exec(
      `UPDATE accounts
       SET session_token = NULL,
           session_token_saved_at = NULL,
           session_token_expires_at = NULL
       WHERE session_token IS NOT NULL
         AND (
           (session_token_expires_at IS NOT NULL
            AND session_token_expires_at <= SYSUTCDATETIME())
           OR (
             session_token_expires_at IS NULL
             AND session_token_saved_at IS NOT NULL
             AND session_token_saved_at <= DATEADD(second, -?, SYSUTCDATETIME())
           )
         )`,
      [ttlSec],
    );
    return Number(result?.changes || 0);
  }

  /**
   * Clear expired tokens from DB + memory. Returns how many were revoked.
   */
  async purgeExpired() {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const dbPurged = await this._purgeExpiredInDb();
      const now = Date.now();
      let memPurged = 0;
      for (const [id, entry] of this._tokens) {
        if (entry.expiresAt && entry.expiresAt <= now) {
          this._tokens.delete(id);
          memPurged += 1;
        }
      }
      const purged = Math.max(dbPurged, memPurged);
      if (purged > 0) {
        logger.info(
          "TOKEN_STORE",
          `Purged expired tokens (db=${dbPurged}, memory=${memPurged})`,
        );
      }
      return { dbPurged, memPurged, purged };
    });
  }

  async _loadFromDb() {
    const db = this._db();
    const rows = await db.all(
      `SELECT id, email, session_token, session_token_saved_at, session_token_expires_at
       FROM accounts
       WHERE session_token IS NOT NULL`,
    );
    this._tokens = new Map();
    const now = Date.now();
    for (const row of rows || []) {
      const token = row.session_token;
      if (!token) continue;
      const expiresAt = toDate(row.session_token_expires_at)?.getTime() || 0;
      if (expiresAt && expiresAt <= now) continue;
      const savedAt = toDate(row.session_token_saved_at)?.getTime() || now;
      this._tokens.set(String(row.id), {
        session_token: token,
        email: row.email || null,
        savedAt,
        expiresAt: expiresAt || now + effectiveTokenTtlMs(),
      });
    }
  }

  /**
   * Merge any valid DB tokens missing from the in-memory map (e.g. written by
   * an external harvest script while the bot was running).
   * @returns {Promise<number>} number of tokens newly loaded into memory
   */
  async syncMissingFromDb() {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const db = this._db();
      const rows = await db.all(
        `SELECT id, email, session_token, session_token_saved_at, session_token_expires_at
         FROM accounts
         WHERE session_token IS NOT NULL
           AND session_token_expires_at IS NOT NULL
           AND session_token_expires_at > SYSUTCDATETIME()`,
      );
      const now = Date.now();
      let added = 0;
      for (const row of rows || []) {
        const id = String(row.id);
        if (this._tokens.has(id)) continue;
        const token = row.session_token;
        if (!token) continue;
        const expiresAt = toDate(row.session_token_expires_at)?.getTime() || 0;
        if (expiresAt && expiresAt <= now) continue;
        const savedAt = toDate(row.session_token_saved_at)?.getTime() || now;
        this._tokens.set(id, {
          session_token: token,
          email: row.email || null,
          savedAt,
          expiresAt: expiresAt || now + effectiveTokenTtlMs(),
        });
        added += 1;
      }
      if (added > 0) {
        logger.info(
          "TOKEN_STORE",
          `Synced ${added} missing token(s) from DB into memory`,
        );
      }
      return added;
    });
  }

  /**
   * One-time import from legacy JSON store (data/ or datta/).
   */
  async _importJsonIfPresent() {
    const candidates = [
      path.join(process.cwd(), "data", "session_tokens.json"),
      path.join(process.cwd(), "datta", "session_tokens.json"),
    ];

    for (const filePath of candidates) {
      let raw;
      try {
        raw = await fsp.readFile(filePath, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") {
          logger.warn("TOKEN_STORE", `JSON read failed (${filePath}): ${error.message}`);
        }
        continue;
      }

      let parsed;
      try {
        parsed = JSON.parse(raw || "{}");
      } catch (error) {
        logger.warn("TOKEN_STORE", `JSON parse failed (${filePath}): ${error.message}`);
        continue;
      }

      const now = Date.now();
      let imported = 0;
      for (const [id, entry] of Object.entries(parsed)) {
        if (!entry?.session_token) continue;
        if (entry.expiresAt && entry.expiresAt <= now) continue;
        if (this._tokens.has(String(id))) continue;
        try {
          await this._upsertDb(
            id,
            entry.session_token,
            entry.email || null,
            entry.savedAt || now,
            entry.expiresAt || now + effectiveTokenTtlMs(),
          );
          this._tokens.set(String(id), {
            session_token: entry.session_token,
            email: entry.email || null,
            savedAt: entry.savedAt || now,
            expiresAt: entry.expiresAt || now + effectiveTokenTtlMs(),
          });
          imported++;
        } catch (error) {
          logger.warn(
            "TOKEN_STORE",
            `JSON import skip account ${id}: ${error.message}`,
          );
        }
      }

      if (imported > 0) {
        logger.info(
          "TOKEN_STORE",
          `Imported ${imported} token(s) from ${filePath} into SQL Server`,
        );
      }

      // Rename so we don't re-import every boot
      try {
        await fsp.rename(filePath, `${filePath}.migrated`);
      } catch (_) {
        /* ignore */
      }
    }
  }

  async _upsertDb(accountId, sessionToken, email, savedAtMs, expiresAtMs) {
    const db = this._db();
    const savedAt = new Date(savedAtMs);
    const expiresAt = new Date(expiresAtMs);
    await db.exec(
      `UPDATE accounts
       SET session_token = ?,
           session_token_saved_at = ?,
           session_token_expires_at = ?
       WHERE id = ?`,
      [sessionToken, savedAt, expiresAt, accountId],
    );
    // email is already on accounts; ignore the arg for DB write
    void email;
  }

  async _clearDb(accountIds) {
    const ids = [...new Set((accountIds || []).map(String))];
    if (!ids.length) return;
    const db = this._db();
    await db.execIn(
      (ph) =>
        `UPDATE accounts
         SET session_token = NULL,
             session_token_saved_at = NULL,
             session_token_expires_at = NULL
         WHERE id IN (${ph})`,
      ids,
    );
  }

  async ensureLoaded() {
    if (!this._loaded) await this.init();
  }

  count() {
    return this._tokens.size;
  }

  has(accountId) {
    return this._tokens.has(String(accountId));
  }

  get(accountId) {
    return this._tokens.get(String(accountId)) || null;
  }

  listAccountIds() {
    return [...this._tokens.keys()];
  }

  /**
   * Save or overwrite a token for an account (fresh login — new TTL clock).
   */
  async put(accountId, sessionToken, email = null) {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const now = Date.now();
      const expiresAt = now + effectiveTokenTtlMs();
      await this._upsertDb(accountId, sessionToken, email, now, expiresAt);
      this._tokens.set(String(accountId), {
        session_token: sessionToken,
        email: email || null,
        savedAt: now,
        expiresAt,
      });
      logger.debug(
        "TOKEN_STORE",
        `Saved token for account ${accountId}${email ? ` (${email})` : ""}`,
      );
    });
  }

  /**
   * Park a token back into the store without resetting the TTL clock.
   */
  async park(accountId, sessionToken, email = null) {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const key = String(accountId);
      const existing = this._tokens.get(key);
      const now = Date.now();
      const savedAt = existing?.savedAt || now;
      const expiresAt =
        existing?.expiresAt && existing.expiresAt > now
          ? existing.expiresAt
          : now + effectiveTokenTtlMs();
      await this._upsertDb(accountId, sessionToken, email, savedAt, expiresAt);
      this._tokens.set(key, {
        session_token: sessionToken,
        email: email || existing?.email || null,
        savedAt,
        expiresAt,
      });
      logger.debug(
        "TOKEN_STORE",
        `Parked token for account ${accountId}${email ? ` (${email})` : ""}`,
      );
    });
  }

  async remove(accountId) {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const key = String(accountId);
      const existed = this._tokens.has(key);
      await this._clearDb([key]);
      this._tokens.delete(key);
      if (existed) {
        logger.debug("TOKEN_STORE", `Removed token for account ${key}`);
      }
      return existed;
    });
  }

  async removeMany(accountIds = []) {
    const ids = [...new Set((accountIds || []).map(String))];
    if (!ids.length) return 0;
    return this._withLock(async () => {
      await this.ensureLoaded();
      let removed = 0;
      for (const id of ids) {
        if (this._tokens.delete(id)) removed++;
      }
      await this._clearDb(ids);
      if (removed > 0) {
        logger.info(
          "TOKEN_STORE",
          `Removed ${removed} token(s) from store (batch)`,
        );
      }
      return removed;
    });
  }

  /**
   * Delete tokens whose DB status is need_review or visit_review.
   */
  async purgeNeedReview() {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const db = this._db();
      const rows = await db.all(
        `SELECT id FROM accounts
         WHERE session_token IS NOT NULL
           AND status IN ('need_review', 'visit_review')`,
      );
      const ids = (rows || []).map((r) => String(r.id));
      // Also drop cache entries for accounts missing from DB meta
      const cachedIds = [...this._tokens.keys()];
      const metaById = await this._lookupAccountMeta(cachedIds);
      for (const id of cachedIds) {
        const meta = metaById.get(id);
        if (
          !meta ||
          meta.status === "need_review" ||
          meta.status === "visit_review"
        ) {
          if (!ids.includes(id)) ids.push(id);
        }
      }

      if (!ids.length) return 0;
      await this._clearDb(ids);
      let removed = 0;
      for (const id of ids) {
        if (this._tokens.delete(id)) removed++;
      }
      if (removed > 0) {
        logger.info(
          "TOKEN_STORE",
          `Purged ${removed} review/missing token(s); store now ${this._tokens.size}`,
        );
      }
      return removed;
    });
  }

  /** @deprecated Use purgeNeedReview */
  async purgeNonActive() {
    return this.purgeNeedReview();
  }

  async _lookupAccountMeta(ids) {
    const metaById = new Map();
    if (!ids.length) return metaById;
    try {
      const db = this._db();
      const rows = await db.allIn(
        (ph) =>
          `SELECT id, usage_count, status FROM accounts WHERE id IN (${ph})`,
        ids,
      );
      for (const row of rows || []) {
        metaById.set(String(row.id), {
          usage_count: Number(row.usage_count || 0),
          status: String(row.status || ""),
        });
      }
    } catch (error) {
      logger.warn(
        "TOKEN_STORE",
        `account meta lookup failed: ${error.message}`,
      );
    }
    return metaById;
  }

  _shouldPurgeOnScan(meta) {
    return (
      !meta ||
      meta.status === "need_review" ||
      meta.status === "visit_review"
    );
  }

  _isInjectEligible(meta) {
    if (!meta || meta.status !== "active") return false;
    return Number(meta.usage_count || 0) < ACCOUNT_USAGE_LIMIT;
  }

  /**
   * Park many tokens in one DB round-trip (chunked MERGE).
   * @param {Array<{ accountId: string|number, sessionToken: string, email?: string|null }>} entries
   * @returns {Promise<number>} parked count
   */
  async parkMany(entries = []) {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const list = Array.isArray(entries) ? entries : [];
      if (!list.length) return 0;

      const now = Date.now();
      const prepared = [];
      for (const e of list) {
        if (!e?.accountId || !e?.sessionToken) continue;
        const key = String(e.accountId);
        const existing = this._tokens.get(key);
        const savedAt = existing?.savedAt || now;
        const expiresAt =
          existing?.expiresAt && existing.expiresAt > now
            ? existing.expiresAt
            : now + effectiveTokenTtlMs();
        prepared.push({
          id: key,
          token: e.sessionToken,
          email: e.email || existing?.email || null,
          savedAt,
          expiresAt,
        });
      }
      if (!prepared.length) return 0;

      const db = this._db();
      const CHUNK = 80; // 80 * 4 params = 320 (< 2100)
      for (let i = 0; i < prepared.length; i += CHUNK) {
        const chunk = prepared.slice(i, i + CHUNK);
        const valueRows = [];
        const args = [];
        for (const row of chunk) {
          valueRows.push("(?, ?, ?, ?)");
          args.push(
            row.id,
            row.token,
            new Date(row.savedAt),
            new Date(row.expiresAt),
          );
        }
        await db.exec(
          `MERGE accounts AS t
           USING (VALUES ${valueRows.join(", ")}) AS s(id, session_token, saved_at, expires_at)
           ON t.id = TRY_CAST(s.id AS BIGINT)
           WHEN MATCHED THEN UPDATE SET
             session_token = s.session_token,
             session_token_saved_at = s.saved_at,
             session_token_expires_at = s.expires_at;`,
          args,
        );
        for (const row of chunk) {
          this._tokens.set(row.id, {
            session_token: row.token,
            email: row.email,
            savedAt: row.savedAt,
            expiresAt: row.expiresAt,
          });
        }
      }

      logger.info("TOKEN_STORE", `Parked ${prepared.length} token(s) in batch`);
      return prepared.length;
    });
  }

  /**
   * Take up to `count` inject-eligible tokens in one meta lookup + one DB clear.
   * @returns {Promise<Array<{ accountId: string, session_token: string, email: string|null }>>}
   */
  async takeFreshMany(count, excludeIds = []) {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const need = Math.max(0, Number(count) || 0);
      if (need <= 0) return [];

      const exclude = new Set([...excludeIds].map(String));
      const now = Date.now();

      const candidates = [];
      const expiredIds = [];
      for (const [id, entry] of this._tokens) {
        if (exclude.has(id)) continue;
        if (entry.expiresAt && entry.expiresAt <= now) {
          this._tokens.delete(id);
          expiredIds.push(id);
          continue;
        }
        candidates.push({ id, entry });
      }
      if (expiredIds.length) {
        await this._clearDb(expiredIds).catch((error) => {
          logger.warn(
            "TOKEN_STORE",
            `Clear expired failed: ${error.message}`,
          );
        });
      }
      if (!candidates.length) return [];

      const metaById = await this._lookupAccountMeta(
        candidates.map((c) => c.id),
      );

      const active = [];
      const purgeIds = [];
      for (const c of candidates) {
        const meta = metaById.get(c.id);
        if (this._isInjectEligible(meta)) {
          active.push(c);
        } else if (this._shouldPurgeOnScan(meta)) {
          this._tokens.delete(c.id);
          purgeIds.push(c.id);
        }
      }
      if (purgeIds.length) {
        await this._clearDb(purgeIds).catch((error) => {
          logger.warn("TOKEN_STORE", `Purge clear failed: ${error.message}`);
        });
      }
      if (!active.length) return [];

      active.sort((a, b) => {
        const ua = metaById.get(a.id)?.usage_count ?? 0;
        const ub = metaById.get(b.id)?.usage_count ?? 0;
        if (ub !== ua) return ub - ua;
        return Number(a.id) - Number(b.id);
      });

      const picked = active.slice(0, need);
      const pickedIds = picked.map((p) => p.id);
      for (const id of pickedIds) {
        this._tokens.delete(id);
      }
      try {
        await this._clearDb(pickedIds);
      } catch (error) {
        logger.warn(
          "TOKEN_STORE",
          `DB clear after takeFreshMany failed (tokens still returned): ${error.message}`,
        );
      }

      logger.info(
        "TOKEN_STORE",
        `Took ${picked.length} token(s) in batch (requested ${need})`,
      );
      return picked.map((p) => ({
        accountId: p.id,
        session_token: p.entry.session_token,
        email: p.entry.email || null,
      }));
    });
  }

  /**
   * Take a fresh token not in excludeIds. Removes it from the store.
   * Prefers highest usage_count first (4/5 before 0/5).
   */
  async takeFresh(excludeIds = []) {
    const rows = await this.takeFreshMany(1, excludeIds);
    return rows[0] || null;
  }

  async availableCount(excludeIds = []) {
    return this._withLock(async () => {
      await this.ensureLoaded();
      const exclude = new Set([...excludeIds].map(String));
      const now = Date.now();

      const ids = [];
      const expiredIds = [];
      for (const [id, entry] of this._tokens) {
        if (exclude.has(id)) continue;
        if (entry.expiresAt && entry.expiresAt <= now) {
          this._tokens.delete(id);
          expiredIds.push(id);
          continue;
        }
        ids.push(id);
      }
      if (expiredIds.length) {
        await this._clearDb(expiredIds).catch(() => {});
      }
      if (!ids.length) return 0;

      const metaById = await this._lookupAccountMeta(ids);
      let n = 0;
      const purgeIds = [];
      for (const id of ids) {
        const meta = metaById.get(id);
        if (this._isInjectEligible(meta)) {
          n++;
        } else if (this._shouldPurgeOnScan(meta)) {
          this._tokens.delete(id);
          purgeIds.push(id);
        }
      }
      if (purgeIds.length) {
        await this._clearDb(purgeIds).catch(() => {});
      }
      return n;
    });
  }

  async activeTokenCount() {
    return this.availableCount([]);
  }
}

module.exports = new SessionTokenStore();
