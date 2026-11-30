const { chromium } = require("playwright");
const logger = require("../utils/logger");
const { VISIT_API_TIMEOUT_MS, TARGET_SLAVE_HELPS } = require("../utils/constants");
const { cleanSharerName } = require("../utils/sharerName");

const SESSION_COOKIE_NAME = "session_token";
const COOKIE_URL = "https://www.midasbuy.com";
const PROBE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36";
const PROBE_DEBUG =
  String(process.env.PROBE_DEBUG || "").toLowerCase() === "1" ||
  String(process.env.PROBE_DEBUG || "").toLowerCase() === "true";
const PROBE_DEBUG_MAX_LINES = 60;
const PROBE_FAIL_DIAGNOSTICS = true;

/**
 * Single long-lived Chromium used only to open a help link and capture HelpInfo JSON.
 */
class ProbeBrowserService {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.currentAccountId = null;
    this._ready = false;
    this._busy = false;
    this._mutex = Promise.resolve();
  }

  isReady() {
    return this._ready && Boolean(this.page);
  }

  getCurrentAccountId() {
    return this.currentAccountId;
  }

  async init() {
    if (this._ready) return;
    await this._launch();
    this._ready = true;
    logger.info("PROBE_BROWSER", "Probe browser ready");
  }

  async _launch() {
    await this._closeInternal();
    this.browser = await chromium.launch({
      headless: true,
      args: [
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-extensions",
        "--js-flags=--max-old-space-size=128",
      ],
    });
    this.context = await this.browser.newContext({
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
      timezoneId: "Etc/UTC",
      userAgent: PROBE_USER_AGENT,
    });
    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    await this.context.setExtraHTTPHeaders({
      Origin: "https://www.midasbuy.com",
      Referer: "https://www.midasbuy.com/",
      "Accept-Language": "en-US,en;q=0.9",
    });
    await this.context.route("**/*", (route) => {
      const type = route.request().resourceType();
      if (["media", "texttrack"].includes(type)) {
        if (PROBE_DEBUG) {
          const req = route.request();
          logger.info(
            "PROBE_BROWSER",
            `[DBG] route.abort type=${type} method=${req.method()} url=${req.url().slice(0, 180)}`,
          );
        }
        return route.abort();
      }
      return route.continue();
    });
    this.page = await this.context.newPage();
    this.page.setDefaultTimeout(60000);
    this.page.setDefaultNavigationTimeout(60000);
    this.currentAccountId = null;
  }

  async ensureAlive() {
    if (!this.browser || !this.page || !this.browser.isConnected()) {
      this._ready = false;
      await this._launch();
      this._ready = true;
    }
  }

  async injectSessionToken(accountId, sessionToken) {
    await this.ensureAlive();
    await this.context.clearCookies();
    await this.context.addCookies([
      {
        name: SESSION_COOKIE_NAME,
        value: String(sessionToken),
        url: COOKIE_URL,
      },
    ]);
    this.currentAccountId = String(accountId);
  }

  /**
   * Navigate to linkUrl and wait for HelpInfo JSON (only).
   * Also scrapes sharer account name from the page span.
   * @returns {{ ok: boolean, helpInfo?: object, mp_help_id?: string, mp_help_count?: number, customer_player_id?: string, help_value?: number, charge_label?: string, account_name?: string, reason?: string }}
   */
  async captureHelpInfo(linkUrl, { timeoutMs = VISIT_API_TIMEOUT_MS } = {}) {
    return this._withExclusive(async () => {
    try {
      await this.ensureAlive();
      const page = this.page;
      const debugEvents = [];
      const ddEvents = [];
      const diag = {
        reqTotal: 0,
        resTotal: 0,
        reqFailTotal: 0,
        ddHelpReq: 0,
        ddHelpRes: 0,
        ddHelpReqFail: 0,
      };

      const pushDebug = (line) => {
        if (!PROBE_DEBUG) return;
        if (debugEvents.length < PROBE_DEBUG_MAX_LINES) {
          debugEvents.push(line);
        }
      };
      const pushDdEvent = (line) => {
        if (ddEvents.length < 25) ddEvents.push(line);
      };

      const onRequest = (request) => {
        const url = request.url();
        diag.reqTotal += 1;
        if (url.includes("/dd_help_model/")) {
          diag.ddHelpReq += 1;
          pushDdEvent(
            `[DD_REQ] ${request.method()} ${request.resourceType()} ${url.slice(0, 220)}`,
          );
        }
        if (url.includes("midasbuy.com") || url.includes("dd_help_model")) {
          pushDebug(
            `[REQ] ${request.method()} ${request.resourceType()} ${url.slice(0, 220)}`,
          );
        }
      };
      const onRequestFailed = (request) => {
        const url = request.url();
        diag.reqFailTotal += 1;
        if (url.includes("/dd_help_model/")) {
          diag.ddHelpReqFail += 1;
          const err = request.failure()?.errorText || "unknown_error";
          pushDdEvent(
            `[DD_REQ_FAIL] ${request.method()} ${url.slice(0, 220)} :: ${err}`,
          );
        }
        if (url.includes("midasbuy.com") || url.includes("dd_help_model")) {
          const err = request.failure()?.errorText || "unknown_error";
          pushDebug(`[REQ_FAIL] ${request.method()} ${url.slice(0, 220)} :: ${err}`);
        }
      };
      const onConsole = (msg) => {
        const text = msg.text();
        if (text) pushDebug(`[CONSOLE:${msg.type()}] ${text.slice(0, 220)}`);
      };
      const onPageError = (error) => {
        pushDebug(`[PAGE_ERROR] ${String(error?.message || error).slice(0, 220)}`);
      };
      const onFrameNavigated = (frame) => {
        if (frame === page.mainFrame()) {
          pushDebug(`[NAV] ${frame.url().slice(0, 220)}`);
        }
      };

      page.on("request", onRequest);
      page.on("requestfailed", onRequestFailed);
      page.on("console", onConsole);
      page.on("pageerror", onPageError);
      page.on("framenavigated", onFrameNavigated);

      let helpInfo = null;
      const waitPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          cleanup();
          resolve(null);
        }, timeoutMs);

        const onResponse = async (response) => {
          try {
            const url = response.url();
            diag.resTotal += 1;
            if (url.includes("/dd_help_model/")) {
              diag.ddHelpRes += 1;
              pushDdEvent(
                `[DD_RES] ${response.status()} ${response.request().method()} ${url.slice(0, 220)}`,
              );
            }
            if (url.includes("midasbuy.com") || url.includes("dd_help_model")) {
              pushDebug(
                `[RES] ${response.status()} ${response.request().method()} ${url.slice(0, 220)}`,
              );
            }
            if (!url.includes("/dd_help_model/HelpInfo")) return;
            if (response.status() !== 200) return;
            const json = await response.json().catch(() => null);
            if (!json) return;
            const data = json.data || json.mp_help_detail || json;
            if (data?.mp_help_id || json?.data?.mp_help_id) {
              helpInfo = json;
              cleanup();
              resolve(json);
            }
          } catch {
            // ignore parse errors
          }
        };

        const cleanup = () => {
          clearTimeout(timer);
          page.off("response", onResponse);
        };

        page.on("response", onResponse);
      });

      await page.goto(linkUrl, {
        waitUntil: "networkidle",
        timeout: 60000,
      }).catch((e) => {
        logger.warn("PROBE_BROWSER", `Navigation warn: ${e.message}`);
      });

      const captured = await waitPromise;
      if (!captured) {
        if (PROBE_DEBUG || PROBE_FAIL_DIAGNOSTICS) {
          const currentUrl = page.url();
          const title = await page.title().catch(() => "");
          const cookies = await this.context.cookies(COOKIE_URL).catch(() => []);
          const hasSessionCookie = cookies.some((c) => c.name === SESSION_COOKIE_NAME);
          const detailBlock = PROBE_DEBUG
            ? `\n${debugEvents.join("\n")}`
            : "";
          const ddBlock = ddEvents.length
            ? `\n${ddEvents.join("\n")}`
            : "\n[DD] no dd_help_model events captured";
          logger.warn(
            "PROBE_BROWSER",
            `[DBG] HELPINFO_NOT_RECEIVED account=${this.currentAccountId || "-"} url=${linkUrl.slice(0, 180)} page=${currentUrl.slice(0, 180)} title=${title.slice(0, 80)} has_session_cookie=${hasSessionCookie} req=${diag.reqTotal} res=${diag.resTotal} req_fail=${diag.reqFailTotal} dd_req=${diag.ddHelpReq} dd_res=${diag.ddHelpRes} dd_req_fail=${diag.ddHelpReqFail}${ddBlock}${detailBlock}`,
          );
        }
        return { ok: false, reason: "HELPINFO_NOT_RECEIVED" };
      }

      const data = captured.data || captured.mp_help_detail || {};
      const mpHelpId = data.mp_help_id;
      const mpHelpCount = Number(data.mp_help_count ?? 0);
      const extend = data.mp_help_master_help_extend || {};
      const customerPlayerId = extend.player_id
        ? String(extend.player_id)
        : null;
      const provideOpenid = extend.provide_openid
        ? String(extend.provide_openid)
        : null;
      const helpValueRaw = extend.help_value;
      const helpValue =
        helpValueRaw === undefined || helpValueRaw === null || helpValueRaw === ""
          ? null
          : Number(helpValueRaw);

      // Wait until the sharer name text is on the page, then extract it.
      await new Promise((r) => setTimeout(r, 800));
      const accountName = await this._extractSharerAccountName(page);

      if (!mpHelpId) {
        return {
          ok: false,
          reason: "MISSING_MP_HELP_ID",
          helpInfo: captured,
          mp_help_count: mpHelpCount,
          customer_player_id: customerPlayerId,
          provide_openid: provideOpenid,
          help_value: Number.isFinite(helpValue) ? helpValue : null,
          account_name: accountName,
        };
      }

      return {
        ok: true,
        helpInfo: captured,
        mp_help_id: String(mpHelpId),
        mp_help_count: mpHelpCount,
        mp_help_count_max: Number(data.mp_help_count_max ?? TARGET_SLAVE_HELPS),
        customer_player_id: customerPlayerId,
        provide_openid: provideOpenid,
        help_value: Number.isFinite(helpValue) ? helpValue : null,
        account_name: accountName,
      };
    } catch (error) {
      logger.error("PROBE_BROWSER", `captureHelpInfo failed: ${error.message}`);
      return { ok: false, reason: "PROBE_ERROR", error };
    } finally {
      try {
        this.page?.removeAllListeners("request");
        this.page?.removeAllListeners("requestfailed");
        this.page?.removeAllListeners("console");
        this.page?.removeAllListeners("pageerror");
        this.page?.removeAllListeners("framenavigated");
        await this.page?.goto("about:blank", { timeout: 5000 }).catch(() => { });
      } catch { }
    }
    });
  }

  async _withExclusive(fn) {
    let release;
    const previous = this._mutex;
    this._mutex = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    this._busy = true;
    try {
      return await fn();
    } finally {
      this._busy = false;
      release();
    }
  }

  /**
   * Open the help link logged-out and scrape the sharer character name.
   */
  async captureSharerNameLoggedOut(linkUrl, { timeoutMs = 20000 } = {}) {
    return this._withExclusive(async () => {
    try {
      await this.ensureAlive();
      await this.context.clearCookies();
      this.currentAccountId = null;
      const page = this.page;
      await page.goto(String(linkUrl), {
        waitUntil: "domcontentloaded",
        timeout: timeoutMs,
      });
      const accountName = await this._extractSharerAccountName(page);
      return {
        ok: Boolean(accountName),
        account_name: accountName,
      };
    } catch (error) {
      logger.warn(
        "PROBE_BROWSER",
        `Logged-out name scrape failed: ${error.message}`,
      );
      return { ok: false, reason: "PROBE_ERROR", account_name: null };
    } finally {
      try {
        await this.page?.goto("about:blank", { timeout: 5000 }).catch(() => { });
      } catch { }
    }
    });
  }

  /**
   * Extract sharer name from spans like:
   * "الحقيبة المحظوظة المشتركة بواسطة 12wt" or "... by SomeName"
   */
  async _extractSharerAccountName(page, { attempts = 8, delayMs = 500 } = {}) {
    try {
      for (let i = 0; i < attempts; i++) {
        const name = await page.evaluate((marker) => {
          const isPercent = (part) => /^[\d٠-٩]+[%٪]+$/.test(part);
          const lastName = (parts) => {
            for (let i = parts.length - 1; i >= 0; i--) {
              const part = String(parts[i] || "")
                .replace(/(?:[\s\u00a0]*)[\d٠-٩]+[%٪]+\s*$/, "")
                .trim();
              if (part && !isPercent(part)) return part;
            }
            return null;
          };
          const pick = (raw) => {
            const text = String(raw || "").replace(/\s+/g, " ").trim();
            if (!text) return null;
            const arIdx = text.lastIndexOf(marker);
            if (arIdx !== -1) {
              const after = text.slice(arIdx + marker.length).trim();
              const found = lastName(after.split(/\s+/).filter(Boolean));
              if (found) return found;
            }
            const shared = text.match(/\b(?:shared\s+)?by\s+([^\n]+)$/i);
            if (shared) {
              const found = lastName(shared[1].trim().split(/\s+/).filter(Boolean));
              if (found) return found;
            }
            return null;
          };
          const nodes = Array.from(document.querySelectorAll("span, p, div, h1, h2, h3"));
          for (const node of nodes) {
            const found = pick(node.textContent || "");
            if (found) return found;
          }
          return pick(document.body ? document.body.innerText : "");
        }, "بواسطة");
        const cleaned = cleanSharerName(name);
        if (cleaned) return cleaned;
        await new Promise((r) => setTimeout(r, delayMs));
      }
      return null;
    } catch (error) {
      logger.warn(
        "PROBE_BROWSER",
        `Sharer name scrape failed: ${error.message}`,
      );
      return null;
    }
  }

  async abort() {
    try {
      await this.page?.goto("about:blank", { timeout: 5000 }).catch(() => { });
    } catch { }
  }

  async _closeInternal() {
    try {
      await this.context?.close().catch(() => { });
    } catch { }
    try {
      await this.browser?.close().catch(() => { });
    } catch { }
    this.browser = null;
    this.context = null;
    this.page = null;
    this.currentAccountId = null;
  }

  async shutdown() {
    this._ready = false;
    await this._closeInternal();
    logger.info("PROBE_BROWSER", "Probe browser shut down");
  }

  async reload() {
    await this.shutdown();
    await this.init();
  }
}

module.exports = new ProbeBrowserService();
