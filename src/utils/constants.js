// User approval statuses
const PENDING = 0;
const APPROVED = 1;
const BLOCKED = 2;

// Deposit statuses
const DEPOSIT_PENDING = "pending";
const DEPOSIT_PAID = "paid";
const DEPOSIT_CANCELLED = "cancelled";
const DEPOSIT_PENDING_REVIEW = "pending_review";

// Visit result reasons
const VisitResultReasons = {
  SUCCESS: "SUCCESS",
  LOGIN_FAILED: "LOGIN_FAILED",
  SESSION_EXPIRED: "SESSION_EXPIRED",
  BROWSER_CRASHED: "BROWSER_CRASHED",
  NAVIGATION_FAILED: "NAVIGATION_FAILED",
  HELPINFO_NOT_RECEIVED: "HELPINFO_NOT_RECEIVED",
  HELPINFO_ONLY: "HELPINFO_ONLY",
  LIMIT_DAY_ZERO: "LIMIT_DAY_ZERO",
  LIMIT_NO_SLAVE: "LIMIT_NO_SLAVE",
  UNKNOWN_ERROR: "UNKNOWN_ERROR",
  HELP_MAX: "HELP_MAX",
  HELP_LIMIT_TODAY: "HELP_LIMIT_TODAY",
  INSUFFICIENT_ACCOUNTS: "INSUFFICIENT_ACCOUNTS",
  HELP_MAX_NOT_REACHED: "HELP_MAX_NOT_REACHED",
  /** SlaveHelp 2041021 — the help event itself is expired */
  HELP_EXPIRED: "HELP_EXPIRED",
  /** HelpInfo already shows mp_help_count >= TARGET_SLAVE_HELPS (15/15) */
  ALREADY_AT_TARGET: "ALREADY_AT_TARGET",
};

// Link queue statuses (backend verified)
const LinkQueueStatuses = {
  PENDING: "pending",
  PROCESSING: "processing",
  RETRYING: "retrying",
  COMPLETED: "completed",
  PARTIAL: "partial",
  EXPIRED: "expired",
  PAUSED: "paused",
  FAILED: "failed",
  CANCELLED: "cancelled",
};

/** Player-ID → short_link fetch queue (separate from visit link_queue) */
const LinkFetchQueueStatuses = {
  PENDING: "pending",
  PROCESSING: "processing",
  READY: "ready",
  STARTED: "started",
  FAILED: "failed",
  CANCELLED: "cancelled",
};

const MIDAS_BUY_PUBGM_URL =
  "https://www.midasbuy.com/midasbuy/eg/buy/pubgm";
const MIDAS_ACTIVITY_SHARE_URL =
  "https://www.midasbuy.com/pagedoo-s/one?s=1lroXYG0eYa";
const LINK_FETCH_APPID = "1450015065";
const LINK_FETCH_SHORT_LINK_WAIT_MS = 12000;
const LINK_FETCH_SHORT_LINK_MAX_ATTEMPTS = 3;
/** Wait for HelpInfoListByUserId after opening the activity share page (covers slow goto + SPA) */
const LINK_FETCH_HELP_LIST_WAIT_MS = 15000;
const LINK_FETCH_IDLE_POLL_MS = 2000;
/** Wait for /interface/getSaasLoginData after opening buy/pubgm */
const LINK_FETCH_SAAS_LOGIN_WAIT_MS = 45000;
/** Background keepalive interval for the dedicated fetch Chromium */
const LINK_FETCH_BROWSER_KEEPALIVE_MS = 10000;
/**
 * When true: after a successful fetch, auto-add the link to the visit queue
 * (no Start process button). Set to false to require manual Start process.
 */
const LINK_FETCH_AUTO_ENQUEUE = true;
/**
 * Proxy pagedooapi through Node to bypass EdgeOne 567 in headless Chromium.
 * Keep true on production — without it the activity SPA never mounts Share.
 */
const LINK_FETCH_PAGE_DOO_PROXY = true;

// Legacy link statuses (deprecated, use LinkQueueStatuses)
const LINK_QUEUED = "queued";
const LINK_PROCESSING = "processing";
const LINK_DONE = "done";
const LINK_FAILED = "failed";

// Limits
const ACCOUNT_USAGE_LIMIT = 5;
const INVOICE_EXPIRY_MINUTES = 20;
/** Kept for status display compatibility; visit pool removed */
const BROWSER_POOL_SIZE = 1;
const TEMP_BROWSER_POOL_SIZE = 0;
/** Unused leftover; retrying a link uses PAUSED → RETRYING, not this count */
const MAX_VISIT_RETRIES = 5;
/** Sole SlaveHelp / visit completion target (mp_help_count) */
const TARGET_SLAVE_HELPS = 15;
/** Per-account wait for HelpInfo */
const VISIT_API_TIMEOUT_MS = 15000;
/** Min eligible accounts to keep visit service up (matches visit target) */
const SLAVEHELP_BATCH_SIZE = 15;
/** Max visit loops per attempt; each loop uses remaining visits needed, then retry later */
const SLAVEHELP_MAX_BATCHES = 4;
/** Delay before re-queueing a link that exhausted its visit loops */
const VISIT_LOOPS_EXHAUSTED_RETRY_MS = 30_000;
/** HelpInfo probe attempts before expired */
const HELPINFO_PROBE_MAX_ATTEMPTS = 2;
/** Jitter between SlaveHelp API calls */
const SLAVEHELP_JITTER_MIN_MS = 50;
const SLAVEHELP_JITTER_MAX_MS = 100;
/** Max concurrent in-flight SlaveHelp requests per batch */
const SLAVEHELP_CONCURRENCY = 5;
/** Small stagger between launching SlaveHelp requests (ms) */
const SLAVEHELP_LAUNCH_STAGGER_MS = 10;
/** Wait when continuation pool is empty before re-query */
const SLAVEHELP_EMPTY_POOL_WAIT_MS = 15000;
/** Soft cap on pending login-queue jobs (was ~10; too low left tokens unfilled) */
const LOGIN_QUEUE_PENDING_MAX = 80;
/**
 * help_value from HelpInfo mp_help_master_help_extend → charge label
 * 1: 60 UC | 2: 325 / 660 UC | 3: 1800 UC | 4: 3100 UC | 5: 8100 UC
 */
const HELP_VALUE_CHARGE_LABELS = {
  1: "60 UC",
  2: "325 / 660 UC",
  3: "1800 UC",
  4: "3850 UC",
  5: "8100 UC",
};

// Static MidasBuy activity IDs for SlaveHelp API
const MP_SUB_ACTIVITY_ID = "1788316136269973503FLS";
const MP_ACTIVITY_ID = "Activity_1788316135_TMEQTP";
const MIDAS_PLATFORM_APPID = "123123";
const HELPINFO_API_URL =
  "https://pagedooapi.midasbuy.com/api/CallMpgo/osmidas/dd_help_model/HelpInfo";
const HELPINFO_LIST_API_URL =
  "https://pagedooapi.midasbuy.com/api/CallMpgo/osmidas/dd_help_model/HelpInfoListByUserId";
const SLAVEHELP_API_URL =
  "https://pagedooapi.midasbuy.com/api/CallMpgo/osmidas/dd_help_model/SlaveHelp";
const QUERY_LUCK_COUPON_API_URL =
  "https://pagedooapi.midasbuy.com/api/CallMpgo/osmidas/dd_luck_draw_model/QueryLuckCoupon";
const LUCK_DRAW_EXEC_API_URL =
  "https://pagedooapi.midasbuy.com/api/CallMpgo/osmidas/dd_luck_draw_model/LuckDrawExec";
/** Single luck-draw sub-activity for QueryLuckCoupon / LuckDrawExec */
const LUCK_DRAW_SUB_ACTIVITY_ID = "1788316136270011822YXI";
/** Cap UC coupon collects per link */
const UC_COLLECT_MAX_COUPONS = 5;
/** Short pause between LuckDrawExec calls (skip after last coupon) */
const LUCK_DRAW_EXEC_GAP_MIN_MS = 10;
const LUCK_DRAW_EXEC_GAP_MAX_MS = 50;
const UC_COLLECT_STATUS = {
  NONE: "none",
  COLLECTING: "collecting",
  COLLECTED: "collected",
  FAILED: "failed",
};

// Login worker — 1 = one browser, accounts login one-by-one
const MAX_CONCURRENT_LOGINS = 1;
const LOGIN_TIMEOUT_MS = 30000;
const LOGIN_RETRY_MAX = 5;
/** Consecutive hard visit fails before status → visit_review */
const VISIT_FAIL_MAX = 30;
const LOGIN_BATCH_SIZE = 5;
const LOGIN_JITTER_MIN_MS = 400;
const LOGIN_JITTER_MAX_MS = 1200;
const LOGIN_BUSY_RETRY_DELAY_MS = 15000;
const LOGIN_BUSY_CONCURRENT_LIMIT = 1;
const REFILL_JITTER_MIN_MS = 400;
const REFILL_JITTER_MAX_MS = 1200;

// Session / wait
const SESSION_WAIT_POLL_MS = 10_000;
const SESSION_WAIT_MAX_MS = 10 * 60 * 1000;
const REPLACEMENT_WAIT_MAX_MS = 45 * 1000;

// session_token cookie Max-Age from MidasBuy (~30 days)
const SESSION_TOKEN_MAX_AGE_SEC = 2592000;
/** Expire tokens 30 minutes before cookie Max-Age */
const SESSION_TOKEN_TTL_BUFFER_SEC = 1800;
/** Periodic purge of expired session tokens + re-login enqueue */
const EXPIRED_TOKEN_REVOKE_INTERVAL_MS = 6 * 60 * 60 * 1000;

// Application statuses
const APP_PENDING = "pending";
const APP_APPROVED = "approved";
const APP_DECLINED = "declined";

module.exports = {
  VisitResultReasons,
  LinkQueueStatuses,
  LinkFetchQueueStatuses,

  MIDAS_BUY_PUBGM_URL,
  MIDAS_ACTIVITY_SHARE_URL,
  LINK_FETCH_APPID,
  LINK_FETCH_SHORT_LINK_WAIT_MS,
  LINK_FETCH_SHORT_LINK_MAX_ATTEMPTS,
  LINK_FETCH_HELP_LIST_WAIT_MS,
  LINK_FETCH_IDLE_POLL_MS,
  LINK_FETCH_SAAS_LOGIN_WAIT_MS,
  LINK_FETCH_BROWSER_KEEPALIVE_MS,
  LINK_FETCH_AUTO_ENQUEUE,
  LINK_FETCH_PAGE_DOO_PROXY,

  PENDING,
  APPROVED,
  BLOCKED,

  DEPOSIT_PENDING,
  DEPOSIT_PAID,
  DEPOSIT_CANCELLED,
  DEPOSIT_PENDING_REVIEW,

  LINK_QUEUED,
  LINK_PROCESSING,
  LINK_DONE,
  LINK_FAILED,

  APP_PENDING,
  APP_APPROVED,
  APP_DECLINED,

  ACCOUNT_USAGE_LIMIT,
  INVOICE_EXPIRY_MINUTES,
  BROWSER_POOL_SIZE,
  TEMP_BROWSER_POOL_SIZE,
  MAX_VISIT_RETRIES,
  TARGET_SLAVE_HELPS,
  VISIT_API_TIMEOUT_MS,
  SLAVEHELP_BATCH_SIZE,
  SLAVEHELP_MAX_BATCHES,
  VISIT_LOOPS_EXHAUSTED_RETRY_MS,
  HELPINFO_PROBE_MAX_ATTEMPTS,
  SLAVEHELP_JITTER_MIN_MS,
  SLAVEHELP_JITTER_MAX_MS,
  SLAVEHELP_CONCURRENCY,
  SLAVEHELP_LAUNCH_STAGGER_MS,
  SLAVEHELP_EMPTY_POOL_WAIT_MS,
  HELP_VALUE_CHARGE_LABELS,
  MP_SUB_ACTIVITY_ID,
  MP_ACTIVITY_ID,
  MIDAS_PLATFORM_APPID,
  HELPINFO_API_URL,
  HELPINFO_LIST_API_URL,
  SLAVEHELP_API_URL,
  QUERY_LUCK_COUPON_API_URL,
  LUCK_DRAW_EXEC_API_URL,
  LUCK_DRAW_SUB_ACTIVITY_ID,
  UC_COLLECT_MAX_COUPONS,
  LUCK_DRAW_EXEC_GAP_MIN_MS,
  LUCK_DRAW_EXEC_GAP_MAX_MS,
  UC_COLLECT_STATUS,

  MAX_CONCURRENT_LOGINS,
  LOGIN_TIMEOUT_MS,
  LOGIN_RETRY_MAX,
  VISIT_FAIL_MAX,
  LOGIN_BATCH_SIZE,
  LOGIN_QUEUE_PENDING_MAX,
  LOGIN_JITTER_MIN_MS,
  LOGIN_JITTER_MAX_MS,
  LOGIN_BUSY_RETRY_DELAY_MS,
  LOGIN_BUSY_CONCURRENT_LIMIT,
  REFILL_JITTER_MIN_MS,
  REFILL_JITTER_MAX_MS,

  SESSION_WAIT_POLL_MS,
  SESSION_WAIT_MAX_MS,
  REPLACEMENT_WAIT_MAX_MS,
  SESSION_TOKEN_MAX_AGE_SEC,
  SESSION_TOKEN_TTL_BUFFER_SEC,
  EXPIRED_TOKEN_REVOKE_INTERVAL_MS,
};
