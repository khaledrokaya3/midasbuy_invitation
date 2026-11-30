const { chromium } = require("playwright");
const logger = require("../utils/logger");
const {
  MIDAS_BUY_PUBGM_URL,
  MIDAS_ACTIVITY_SHARE_URL,
  LINK_FETCH_SHORT_LINK_WAIT_MS,
  LINK_FETCH_SHORT_LINK_MAX_ATTEMPTS,
  LINK_FETCH_SAAS_LOGIN_WAIT_MS,
  LINK_FETCH_BROWSER_KEEPALIVE_MS,
  LINK_FETCH_PAGE_DOO_PROXY,
  LUCK_DRAW_SUB_ACTIVITY_ID,
} = require("../utils/constants");
const luckDrawApi = require("./luckDrawApiService");
const helpInfoApi = require("./helpInfoApiService");
const shortLinkApi = require("./shortLinkApiService");

const SESSION_COOKIE_NAME = "session_token";
const COUPON_REDEEM_MAX_ROUNDS = 3;
/** Clickable elements on the activity page, same order in DOM and Playwright. */
const ACTIVITY_BUTTON_SELECTOR =
  '[class*="btn_cont"], button, [role="button"]';
const SHARE_TEXT_RE =
  /share|invit|compartilh|convid|compartir|invita|partager|teilen|condivid|поделит|приглас|payla[sş]|davet|共有|シェア|分享|邀请|공유|초대|bagikan|undang|kongsi|chia sẻ|mời|مشارك|شارك|دعوة|ادع/i;
const RECHARGE_TEXT_RE =
  /recarre|recarg|recharge|top ?up|充值|ricarica|aufladen|пополн|y[uü]kle|チャージ|충전|isi ulang|n[aạ]p|شحن|اشحن/i;
/** Per-candidate short_link wait; several candidates may be tried per attempt. */
const SHARE_CANDIDATE_WAIT_MS = 6000;

function appendCopySuffix(shortLink) {
  return shortLinkApi.appendCopySuffix(shortLink);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Dedicated Chromium for player-id → short_link fetch.
 * Flow: login check → switch player → getCharac → redeem coupons (if any) →
 * share → short_link (up to 3 attempts).
 */
class LinkFetchBrowserService {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this._ready = false;
    this._mutex = Promise.resolve();
    this._reviving = null;
    this._keepaliveTimer = null;
  }

  isReady() {
    return this._ready && this._isAlive();
  }

  async init() {
    await this.ensureAlive();
    this._startKeepalive();
    logger.info("LINK_FETCH_BROWSER", "Fetch browser ready");
  }

  _startKeepalive() {
    if (this._keepaliveTimer) return;
    this._keepaliveTimer = setInterval(() => {
      this.ensureAlive().catch((error) => {
        logger.warn(
          "LINK_FETCH_BROWSER",
          `keepalive ensureAlive failed: ${error.message}`,
        );
      });
    }, LINK_FETCH_BROWSER_KEEPALIVE_MS);
    if (typeof this._keepaliveTimer.unref === "function") {
      this._keepaliveTimer.unref();
    }
  }

  _stopKeepalive() {
    if (!this._keepaliveTimer) return;
    clearInterval(this._keepaliveTimer);
    this._keepaliveTimer = null;
  }

  async _launch() {
    await this._closeInternal();
    // Servers have no display — always headless. pagedooapi is proxied via Node
    // because EdgeOne often blocks headless Chromium XHR (HTTP 567).
    const headless = true;
    this.browser = await chromium.launch({
      headless,
      ignoreDefaultArgs: ["--enable-automation"],
      args: [
        "--disable-dev-shm-usage",
        "--no-sandbox",
        "--disable-blink-features=AutomationControlled",
        "--disable-infobars",
        // Chromium "new" headless is closer to headed for WAF / SPA XHR.
        "--headless=new",
      ],
    });
    logger.info("LINK_FETCH_BROWSER", "Chromium launched headless=true (new)");
    this.browser.on("disconnected", () => {
      logger.warn("LINK_FETCH_BROWSER", "Browser disconnected — scheduling revive");
      this._ready = false;
      this.page = null;
      this.context = null;
      this.browser = null;
      setTimeout(() => {
        this.ensureAlive().catch((error) => {
          logger.error(
            "LINK_FETCH_BROWSER",
            `auto-revive after disconnect failed: ${error.message}`,
          );
        });
      }, 750);
    });
    this.context = await this.browser.newContext({
      viewport: { width: 1280, height: 720 },
      locale: "ar-EG",
      timezoneId: "Africa/Cairo",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    });
    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", {
        get: () => undefined,
      });
      if (!window.chrome) {
        Object.defineProperty(window, "chrome", {
          get: () => ({ runtime: {} }),
        });
      }
    });
    await this.context.setExtraHTTPHeaders({
      "Accept-Language": "ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7",
    });
    // Nothing in the fetch flow reads images or video; skipping them cuts
    // several seconds off the buy/pubgm load. Registered first so the more
    // specific routes below still take precedence.
    await this.context.route("**/*", (route) => {
      const type = route.request().resourceType();
      if (type === "image" || type === "media") return route.abort();
      return route.fallback();
    });
    // Blocks ad popups on buy/pubgm without clicking close buttons.
    await this.context.route(
      "**/api/ads/ads_query/query_by_conds*",
      (route) => route.abort(),
    );
    if (LINK_FETCH_PAGE_DOO_PROXY) {
      await this._installPagedooApiProxy();
      logger.info("LINK_FETCH_BROWSER", "pagedooapi Node proxy enabled");
    } else {
      logger.info("LINK_FETCH_BROWSER", "pagedooapi Node proxy disabled");
    }
    this.page = await this.context.newPage();
    this.page.setDefaultTimeout(60000);
    this.page.setDefaultNavigationTimeout(60000);
    this.page.on("close", () => {
      logger.warn("LINK_FETCH_BROWSER", "Page closed — will revive");
      this._ready = false;
      setTimeout(() => {
        this.ensureAlive().catch((error) => {
          logger.error(
            "LINK_FETCH_BROWSER",
            `auto-revive after page close failed: ${error.message}`,
          );
        });
      }, 750);
    });
  }

  _isAlive() {
    try {
      if (!this.browser || !this.browser.isConnected()) return false;
      if (!this.context) return false;
      if (!this.page || this.page.isClosed()) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  async ensureAlive() {
    if (this._isAlive()) {
      this._ready = true;
      return;
    }
    if (this._reviving) return this._reviving;

    this._reviving = (async () => {
      logger.warn("LINK_FETCH_BROWSER", "Browser/page dead — relaunching");
      this._ready = false;
      await this._launch();
      this._ready = true;
      logger.info("LINK_FETCH_BROWSER", "Browser revived");
    })().finally(() => {
      this._reviving = null;
    });

    return this._reviving;
  }

  async revive() {
    logger.warn("LINK_FETCH_BROWSER", "Force revive requested");
    if (this._reviving) await this._reviving.catch(() => { });
    this._ready = false;
    this._reviving = (async () => {
      await this._launch();
      this._ready = true;
      logger.info("LINK_FETCH_BROWSER", "Browser force-revived");
    })().finally(() => {
      this._reviving = null;
    });
    return this._reviving;
  }

  async _withExclusive(fn) {
    let release;
    const prev = this._mutex;
    this._mutex = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async injectSessionToken(sessionToken) {
    await this.ensureAlive();
    await this.context.clearCookies();
    const token = String(sessionToken);
    const deviceId = shortLinkApi.ensureDeviceId({});
    // Domain cookie so www + pagedooapi + activity hosts all receive session_token.
    await this.context.addCookies([
      {
        name: SESSION_COOKIE_NAME,
        value: token,
        domain: ".midasbuy.com",
        path: "/",
      },
      {
        name: "country",
        value: "eg",
        domain: ".midasbuy.com",
        path: "/",
      },
      {
        name: "select_country",
        value: "eg",
        domain: ".midasbuy.com",
        path: "/",
      },
      {
        name: "midasbuyDeviceId",
        value: deviceId,
        domain: ".midasbuy.com",
        path: "/",
      },
    ]);
    return deviceId;
  }

  /**
   * EdgeOne blocks headless Chromium XHR to pagedooapi (HTTP 567) and freezes
   * the activity SPA. Forward those requests through Node fetch instead.
   */
  async _installPagedooApiProxy() {
    await this.context.route(/pagedooapi\.midasbuy\.com/i, async (route) => {
      const request = route.request();
      const origin = "https://www.midasbuy.com";
      const acrh =
        request.headers()["access-control-request-headers"] ||
        "accept,content-type,traceparent,trpc-trans-info,x-requested-with,x-tencent-login-check,x-request-id";

      if (request.method() === "OPTIONS") {
        return route.fulfill({
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
            "Access-Control-Allow-Headers": acrh,
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Max-Age": "86400",
          },
        });
      }

      try {
        const cookies = await this.context.cookies();
        const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const reqHeaders = request.headers();
        const res = await fetch(request.url(), {
          method: request.method(),
          headers: {
            accept: reqHeaders.accept || "application/json, text/plain, */*",
            "content-type":
              reqHeaders["content-type"] || "application/json",
            origin,
            referer: reqHeaders.referer || `${origin}/`,
            "user-agent":
              reqHeaders["user-agent"] ||
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "x-tencent-login-check":
              reqHeaders["x-tencent-login-check"] || "",
            ...(cookieHeader ? { cookie: cookieHeader } : {}),
          },
          body: ["POST", "PUT", "PATCH"].includes(request.method())
            ? request.postData()
            : undefined,
        });
        const bodyBuf = Buffer.from(await res.arrayBuffer());
        const contentType =
          res.headers.get("content-type") || "application/json";
        if (res.status === 567 || /id=statusCode|>567</i.test(bodyBuf.toString("utf8").slice(0, 500))) {
          logger.warn(
            "LINK_FETCH_BROWSER",
            `pagedooapi EdgeOne 567 via proxy url=${request.url().slice(0, 120)}`,
          );
        }
        return route.fulfill({
          status: res.status,
          headers: {
            "content-type": contentType,
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Headers": acrh,
            "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          },
          body: bodyBuf,
        });
      } catch (error) {
        logger.warn(
          "LINK_FETCH_BROWSER",
          `pagedooapi proxy failed: ${error.message}`,
        );
        return route.abort();
      }
    });
  }
  async _gotoActivityPage(page, shouldAbort) {
    if (shouldAbort()) {
      const err = new Error("ABORTED");
      err.code = "ABORTED";
      throw err;
    }
    logger.info(
      "LINK_FETCH_BROWSER",
      `Activity page goto: ${MIDAS_ACTIVITY_SHARE_URL}`,
    );

    let pagedooHits = 0;
    let pagedooFails = 0;
    const onReq = (req) => {
      if (/pagedooapi\.midasbuy\.com/i.test(req.url())) pagedooHits += 1;
    };
    const onFail = (req) => {
      if (/pagedooapi\.midasbuy\.com|pagedoo\.midasbuy\.com|midasbuy\.com\/pagedoo/i.test(req.url())) {
        pagedooFails += 1;
        logger.warn(
          "LINK_FETCH_BROWSER",
          `activity req failed: ${req.failure()?.errorText || "?"} ${req.url().slice(0, 120)}`,
        );
      }
    };
    page.on("request", onReq);
    page.on("requestfailed", onFail);

    try {
      await page.goto(MIDAS_ACTIVITY_SHARE_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      await page.waitForLoadState("load").catch(() => { });
      // Give the SPA time to hydrate (production/headless is slower than local).
      await sleep(5000);
      await page
        .evaluate(() => window.scrollTo(0, document.body.scrollHeight))
        .catch(() => { });
      await sleep(1000);
      await page.evaluate(() => window.scrollTo(0, 0)).catch(() => { });
      await sleep(500);

      // If SPA never called pagedooapi, one reload often kicks hydration.
      if (pagedooHits === 0) {
        logger.warn(
          "LINK_FETCH_BROWSER",
          `Activity SPA quiet (pagedooHits=0 fails=${pagedooFails}) — reloading once`,
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
        await sleep(5000);
        await page
          .evaluate(() => window.scrollTo(0, document.body.scrollHeight))
          .catch(() => { });
        await sleep(800);
      }
    } finally {
      page.off("request", onReq);
      page.off("requestfailed", onFail);
    }

    logger.info(
      "LINK_FETCH_BROWSER",
      `Activity settled pagedooHits=${pagedooHits} fails=${pagedooFails}`,
    );
  }

  async _activityButtons(page) {
    return await page
      .evaluate((selector) => {
        return Array.from(document.querySelectorAll(selector))
          .slice(0, 40)
          .map((el, index) => {
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return {
              index,
              text: (el.innerText || el.textContent || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 60),
              visible:
                rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== "hidden" &&
                style.display !== "none",
            };
          });
      }, ACTIVITY_BUTTON_SELECTOR)
      .catch(() => []);
  }

  _logActivityButtons(buttons) {
    const summary = buttons
      .filter((b) => b.visible && b.text)
      .map((b) => `#${b.index}"${b.text}"`)
      .join(" | ")
      .slice(0, 500);
    logger.info(
      "LINK_FETCH_BROWSER",
      `Activity buttons: ${summary || "none"}`,
    );
  }

  /**
   * The share button text depends on the language MidasBuy serves the server,
   * so prefer share-like labels and otherwise try anything that is not a
   * recharge CTA.
   */
  _pickShareCandidates(buttons) {
    const visible = buttons.filter((b) => b.visible && b.text);
    const shareLike = visible.filter((b) => SHARE_TEXT_RE.test(b.text));
    if (shareLike.length) return shareLike.slice(0, 4);
    return visible.filter((b) => !RECHARGE_TEXT_RE.test(b.text)).slice(0, 4);
  }

  /**
   * pagedoo calls carry the identity the activity actually uses: the game
   * user_id (hy_gameid), the midas uid and, once a help event exists, its id.
   * The pool account's stored openid is a different id and returns an empty
   * HelpInfoList, so prefer whatever the page sent.
   */
  /**
   * Build the share link straight from an existing help event. Needs no SPA:
   * HelpInfoListByUserId keyed on the player's game openid, then short_link.
   *
   * @returns {{shortLink: string|null, listOk: boolean, listCount: number, hasFetchable: boolean}}
   */
  async _shortLinkViaHttp(account, playerId, characName) {
    const listResult = await helpInfoApi.fetchHelpInfoListByUserId(
      account,
      playerId,
    );
    const helpList = listResult.helpList || [];
    const fetchable = shortLinkApi.pickFetchableHelpEvent(helpList);
    const helpExpired =
      Boolean(listResult.ok) &&
      !fetchable?.mp_help_id &&
      shortLinkApi.hasOnlyExpiredUnfinishedHelps(helpList);
    const base = {
      shortLink: null,
      listOk: Boolean(listResult.ok),
      listCount: helpList.length,
      hasFetchable: Boolean(fetchable?.mp_help_id),
      helpExpired,
    };

    if (!base.hasFetchable) {
      logger.warn(
        "LINK_FETCH_BROWSER",
        helpExpired
          ? `Unfinished help events are expired list=${base.listCount} — not creating a short link`
          : `No fetchable help event listOk=${base.listOk} list=${base.listCount}`,
      );
      return base;
    }

    const created = await shortLinkApi.createShortLinkFromHelp(account, {
      mpHelpId: fetchable.mp_help_id,
      characName: characName || "Player",
      expireAt: fetchable.mp_help_expire_time,
    });
    if (created.ok && created.shortLink) {
      logger.info(
        "LINK_FETCH_BROWSER",
        `short_link via HTTP from help ${fetchable.mp_help_id} ` +
        `(${fetchable.mp_help_count}/${fetchable.mp_help_count_max})`,
      );
      return { ...base, shortLink: created.shortLink };
    }
    logger.warn(
      "LINK_FETCH_BROWSER",
      `HTTP short_link failed reason=${created.reason}`,
    );
    return base;
  }

  _watchActivityIdentity(page) {
    const identity = { userId: "", muid: "", mpHelpId: "", playerId: "" };
    const onRequest = (request) => {
      if (!/pagedooapi\.midasbuy\.com/i.test(request.url())) return;
      const post = request.postData();
      if (!post) return;
      try {
        const body = JSON.parse(post);
        const meta = body.meta_data || body.mp_luck_draw_meta_data || {};
        if (body.user_id) identity.userId = String(body.user_id);
        if (meta.muid) identity.muid = String(meta.muid);
        if (meta.player_id) identity.playerId = String(meta.player_id);
        const helpId = meta.midasbuy_web_help_id || body.mp_help_id;
        if (helpId) identity.mpHelpId = String(helpId);
      } catch (_) { }
    };
    page.on("request", onRequest);
    return { identity, stop: () => page.off("request", onRequest) };
  }

  async _activityPlayerIds(page) {
    return await page
      .locator("body")
      .innerText()
      .then((text) =>
        [...text.matchAll(/[（(](\d{6,20})[)）]/g)].map((m) => m[1]),
      )
      .catch(() => []);
  }

  /**
   * Binding on buy/pubgm does not carry over to pagedoo — production showed the
   * activity still bound to an unrelated player, so its share state belonged to
   * that player. Re-bind here when the displayed id is not the target.
   */
  async _ensureActivityPlayer(page, playerId, shouldAbort) {
    const shown = await this._activityPlayerIds(page);
    if (!shown.length || shown.includes(String(playerId))) {
      return { switched: false, shown };
    }

    logger.warn(
      "LINK_FETCH_BROWSER",
      `Activity player mismatch target=${playerId} page=${shown.join(",")} — rebinding`,
    );

    let form = null;
    const ui = await this._waitForPlayerSwitchUi(page, 8000);
    if (ui) {
      form = await this._openPlayerIdForm(page, ui, shouldAbort);
    }
    // pagedoo does not use the shop's switch markup — fall back to clicking the
    // "name（id）" display itself, then its ancestors.
    if (!form) {
      form = await this._openPlayerFormFromDisplay(page, shown[0]);
    }
    // Last resort: the stale player lives in web storage, so drop it and let
    // the activity re-ask for a player id.
    if (!form) {
      await this._logActivityStorage(page, shown[0]);
      const cleared = await this._clearActivityPlayerStorage(page, shown[0]);
      if (cleared) {
        await this._gotoActivityPage(page, shouldAbort);
        const afterClear = await this._activityPlayerIds(page);
        if (afterClear.includes(String(playerId))) {
          return { switched: true, shown: afterClear };
        }
        const retryUi = await this._waitForPlayerSwitchUi(page, 8000);
        if (retryUi) {
          form = await this._openPlayerIdForm(page, retryUi, shouldAbort);
        }
        if (!form) {
          form = await this._openPlayerFormFromDisplay(page, afterClear[0]);
        }
      }
    }
    if (!form) {
      logger.warn("LINK_FETCH_BROWSER", "Activity player form did not open");
      return { switched: false, shown };
    }

    await form.input.click({ timeout: 5000, force: true }).catch(() => { });
    await form.input.fill("").catch(() => { });
    await form.input.fill(String(playerId)).catch(() => { });

    const settled = Promise.race([
      page
        .waitForResponse(
          (res) =>
            res.url().includes("/interface/getCharac") &&
            res.request().method() === "POST",
          { timeout: 20000 },
        )
        .catch(() => null),
      this._waitForQueryLuckCoupon(page, 20000),
    ]);

    await this._confirmPlayerIdForm(form);
    await settled;
    await sleep(4000);

    const after = await this._activityPlayerIds(page);
    const switched = after.includes(String(playerId));
    logger.info(
      "LINK_FETCH_BROWSER",
      `Activity player after rebind=${after.join(",") || "—"} switched=${switched}`,
    );
    return { switched, shown: after };
  }

  /**
   * Click the element showing "name（id）" (and its ancestors) until the
   * player-id iframe appears.
   */
  async _openPlayerFormFromDisplay(page, staleId) {
    if (!staleId) return null;

    const marked = await page
      .evaluate((id) => {
        const nodes = Array.from(
          document.querySelectorAll("div, span, p, a, button"),
        ).filter((el) => (el.innerText || "").includes(id));
        if (!nodes.length) return 0;
        // Innermost node holding the id, plus a few ancestors as click targets.
        let target = nodes[nodes.length - 1];
        let depth = 0;
        while (target && depth < 4) {
          target.setAttribute("data-fetch-player-display", String(depth));
          target = target.parentElement;
          depth += 1;
        }
        return depth;
      }, String(staleId))
      .catch(() => 0);

    if (!marked) {
      logger.warn(
        "LINK_FETCH_BROWSER",
        `Player display for ${staleId} not found in DOM`,
      );
      return null;
    }

    for (let depth = 0; depth < marked; depth++) {
      const locator = page
        .locator(`[data-fetch-player-display="${depth}"]`)
        .first();
      await locator.scrollIntoViewIfNeeded().catch(() => { });
      await locator.click({ timeout: 4000, force: true }).catch(() => { });
      const form = await this._playerIdFormIfOpen(page, 3000);
      if (form) {
        logger.info(
          "LINK_FETCH_BROWSER",
          `Activity player form opened from display depth=${depth}`,
        );
        return form;
      }
    }
    return null;
  }

  /**
   * The stale player comes from somewhere the buy page bind does not touch;
   * log where it is stored so it can be cleared directly.
   */
  async _logActivityStorage(page, staleId) {
    const entries = await page
      .evaluate((stale) => {
        const out = [];
        for (const name of ["localStorage", "sessionStorage"]) {
          const store = window[name];
          if (!store) continue;
          for (let i = 0; i < store.length; i++) {
            const key = store.key(i);
            const value = store.getItem(key) || "";
            if (!stale || value.includes(stale) || key.includes(stale)) {
              out.push(`${name}:${key}=${value.slice(0, 160)}`);
            }
          }
        }
        return out;
      }, String(staleId || ""))
      .catch(() => []);

    logger.info(
      "LINK_FETCH_BROWSER",
      `Storage holding ${staleId}: ${entries.slice(0, 6).join(" || ").slice(0, 700) || "none"}`,
    );
  }

  async _clearActivityPlayerStorage(page, staleId) {
    const removed = await page
      .evaluate((stale) => {
        let count = 0;
        for (const name of ["localStorage", "sessionStorage"]) {
          const store = window[name];
          if (!store) continue;
          const keys = [];
          for (let i = 0; i < store.length; i++) keys.push(store.key(i));
          for (const key of keys) {
            const value = store.getItem(key) || "";
            if (stale && !value.includes(stale) && !key.includes(stale)) {
              continue;
            }
            store.removeItem(key);
            count += 1;
          }
        }
        return count;
      }, String(staleId || ""))
      .catch(() => 0);

    logger.info(
      "LINK_FETCH_BROWSER",
      `Cleared ${removed} storage entries holding player ${staleId}`,
    );
    return removed;
  }

  async _confirmPlayerIdForm(form) {
    const okBtn = form.iframe
      .locator(
        "div[class*='Button_btn_primary'], div.Button_text__WeIeb, div[class*='Button_text']",
      )
      .filter({ hasText: /^OK$|^موافق$|^确认$/ })
      .first();
    if (await okBtn.count().catch(() => 0)) {
      await okBtn.click({ timeout: 8000, force: true }).catch(() => { });
      return;
    }
    await form.iframe
      .getByText("OK", { exact: true })
      .first()
      .click({ timeout: 8000, force: true })
      .catch(() => { });
  }

  _playerIdIframeLocator(page) {
    return page.frameLocator(
      'iframe[src*="playerid_enter"], iframe[src*="common-sdk?id=playerid"], iframe[src*="playerid"]',
    );
  }

  async _playerIdFormIfOpen(page, timeoutMs = 1500) {
    const iframe = this._playerIdIframeLocator(page);
    const input = iframe
      .locator('input[type="text"][maxlength="30"], input[type="text"]')
      .first();
    try {
      await input.waitFor({ state: "visible", timeout: timeoutMs });
      return { iframe, input };
    } catch (_) {
      return null;
    }
  }

  /**
   * Prefer the switch icon (logged-in user already has a player bound).
   * Only fall back to the empty-state entry after a grace period — the entry
   * wrapper can be "visible" while the real switch is still mounting.
   */
  async _waitForPlayerSwitchUi(page, timeoutMs = 30000) {
    const switchBtn = page.locator('[class*="MidasbuyUI-switch_btn"]').last();
    const playerEntry = page
      .locator(
        '[data-component-id="playerIdInputEntry"], [data-id="player_id_entry_outside"]',
      )
      .first();
    const deadline = Date.now() + timeoutMs;
    const entryGraceMs = Math.min(8000, Math.floor(timeoutMs * 0.4));
    const started = Date.now();
    while (Date.now() < deadline) {
      if (await switchBtn.isVisible().catch(() => false)) {
        return { kind: "switch", locator: switchBtn };
      }
      if (
        Date.now() - started >= entryGraceMs &&
        (await playerEntry.isVisible().catch(() => false))
      ) {
        return { kind: "entry", locator: playerEntry };
      }
      await sleep(250);
    }
    if (await playerEntry.isVisible().catch(() => false)) {
      return { kind: "entry", locator: playerEntry };
    }
    return null;
  }

  /**
   * MidasBuy's switch control often ignores a single click. Run strategies in
   * order and stop as soon as the player-id iframe input is visible.
   */
  async _clickUntilPlayerIdForm(page, locator, shouldAbort) {
    await locator.scrollIntoViewIfNeeded().catch(() => { });
    await sleep(150);

    const icon = locator
      .locator('i.i-midas\\:switch, i[class*="switch"], i.icon')
      .first();
    const hasIcon = (await icon.count().catch(() => 0)) > 0;

    const strategies = [
      {
        name: "click",
        run: () => locator.click({ timeout: 2500 }),
      },
      hasIcon
        ? {
          name: "icon",
          run: () => icon.click({ timeout: 2000 }),
        }
        : null,
      hasIcon
        ? {
          name: "icon-force",
          run: () => icon.click({ timeout: 2000, force: true }),
        }
        : null,
      {
        name: "force",
        run: () => locator.click({ timeout: 2500, force: true }),
      },
      {
        name: "box-click",
        run: async () => {
          const box = await locator.boundingBox().catch(() => null);
          if (!box) throw new Error("no-box");
          await page.mouse.click(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
        },
      },
      {
        name: "dispatch",
        run: () =>
          locator.evaluate((el) => {
            const target = el.querySelector("i") || el;
            const rect = target.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            const opts = {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: x,
              clientY: y,
              button: 0,
              buttons: 1,
            };
            for (const type of [
              "pointerover",
              "pointerenter",
              "mouseover",
              "mouseenter",
              "pointerdown",
              "mousedown",
              "pointerup",
              "mouseup",
              "click",
            ]) {
              target.dispatchEvent(new MouseEvent(type, opts));
            }
            if (typeof target.click === "function") target.click();
            const head =
              el.closest('[class*="user_head"]') ||
              el.closest('[class*="MidasbuyUI-user"]') ||
              el.parentElement;
            if (head && head !== el && typeof head.click === "function") {
              head.click();
            }
          }),
      },
    ].filter(Boolean);

    for (const strategy of strategies) {
      if (shouldAbort()) {
        const err = new Error("ABORTED");
        err.code = "ABORTED";
        throw err;
      }
      try {
        await strategy.run();
      } catch (_) {
        continue;
      }
      logger.info(
        "LINK_FETCH_BROWSER",
        `Player UI click method=${strategy.name}`,
      );
      const opened = await this._playerIdFormIfOpen(page, 3500);
      if (opened) return opened;
    }
    return null;
  }

  async _openPlayerIdForm(page, ui, shouldAbort) {
    const already = await this._playerIdFormIfOpen(page, 800);
    if (already) return already;

    for (let attempt = 1; attempt <= 6; attempt++) {
      if (shouldAbort()) {
        const err = new Error("ABORTED");
        err.code = "ABORTED";
        throw err;
      }

      // Re-resolve every attempt — SPA can replace the node after failed clicks.
      const fresh = await this._waitForPlayerSwitchUi(page, 6000);
      if (fresh) ui = fresh;

      logger.info(
        "LINK_FETCH_BROWSER",
        `Player UI click attempt ${attempt}/6 kind=${ui.kind}`,
      );

      const opened = await this._clickUntilPlayerIdForm(
        page,
        ui.locator,
        shouldAbort,
      );
      if (opened) return opened;

      // If we hit the empty-state entry and it did nothing, force switch next.
      if (ui.kind === "entry") {
        const switchBtn = page
          .locator('[class*="MidasbuyUI-switch_btn"]')
          .last();
        if (await switchBtn.isVisible().catch(() => false)) {
          ui = { kind: "switch", locator: switchBtn };
          const again = await this._clickUntilPlayerIdForm(
            page,
            ui.locator,
            shouldAbort,
          );
          if (again) return again;
        }
      }

      await sleep(400 + attempt * 150);
    }
    return null;
  }

  _waitForQueryLuckCoupon(page, timeoutMs = 15000) {
    return page
      .waitForResponse(
        (res) =>
          /QueryLuckCoupon/i.test(res.url()) &&
          res.request().method() === "POST",
        { timeout: timeoutMs },
      )
      .catch(() => null);
  }

  async _customerFromQueryResponse(queryRes, playerId) {
    let customer = {
      userId: "",
      playerId: String(playerId),
      mpHelpId: "",
    };
    let coupons = [];
    if (!queryRes) return { customer, coupons };

    try {
      const post = queryRes.request().postData();
      const reqBody = post ? JSON.parse(post) : {};
      customer = {
        userId: String(reqBody.user_id || ""),
        playerId: String(
          reqBody.mp_luck_draw_meta_data?.player_id || playerId,
        ),
        mpHelpId: String(
          reqBody.mp_luck_draw_meta_data?.midasbuy_web_help_id || "",
        ),
      };
      const json = await queryRes.json().catch(() => null);
      if (json) {
        coupons = luckDrawApi.collectCouponsFromQueryJson(
          json,
          LUCK_DRAW_SUB_ACTIVITY_ID,
        );
      }
    } catch (error) {
      logger.warn(
        "LINK_FETCH_BROWSER",
        `Parse QueryLuckCoupon failed: ${error.message}`,
      );
    }
    return { customer, coupons };
  }

  /**
   * Redeem pending luck-draw coupons (same APIs as auto UC collect), re-checking
   * over HTTP until none remain.
   */
  async _redeemPendingCoupons(
    account,
    playerId,
    shouldAbort,
    firstQueryPromise = null,
  ) {
    let batchUc = 0;
    let couponCount = 0;

    if (!account?.session_token) {
      return { batchUc: 0, couponCount: 0 };
    }

    let lastCustomer = null;

    for (let round = 1; round <= COUPON_REDEEM_MAX_ROUNDS; round++) {
      if (shouldAbort()) break;

      // Only round 1 can reuse the page's own query. Later rounds re-check over
      // HTTP — reloading the SPA just to re-read coupons cost ~10s per round.
      const queryRes =
        round === 1 && firstQueryPromise ? await firstQueryPromise : null;

      let { customer, coupons } = await this._customerFromQueryResponse(
        queryRes,
        playerId,
      );
      if (!customer.userId && lastCustomer) customer = { ...lastCustomer };

      // Fallback: HTTP query with DB account identity if page query missed.
      if (!coupons.length) {
        const fallbackCustomer = {
          userId: String(customer.userId || account.openid || ""),
          playerId: String(
            customer.playerId || account.player_id || playerId,
          ),
          mpHelpId: String(
            customer.mpHelpId || lastCustomer?.mpHelpId || "",
          ),
        };
        if (fallbackCustomer.userId) {
          const apiAccount = {
            ...account,
            openid: fallbackCustomer.userId,
          };
          const queried = await luckDrawApi.queryAllLuckCoupons(
            apiAccount,
            fallbackCustomer,
          );
          if (queried.ok && queried.coupons?.length) {
            coupons = queried.coupons;
            customer = fallbackCustomer;
          }
        }
      }

      if (!coupons.length) {
        logger.info(
          "LINK_FETCH_BROWSER",
          `Coupon redeem round ${round}: no coupons`,
        );
        break;
      }

      logger.info(
        "LINK_FETCH_BROWSER",
        `Coupon redeem round ${round}: ${coupons.length} coupon group(s)`,
      );

      if (!customer.userId) {
        customer.userId = String(account.openid || "");
      }
      lastCustomer = { ...customer };
      const apiAccount = {
        ...account,
        openid: customer.userId || account.openid,
      };

      const drawn = await luckDrawApi.collectAllCoupons(
        apiAccount,
        customer,
        coupons,
        {},
      );
      batchUc += Number(drawn.batchUc || 0);
      couponCount += Number(drawn.couponCount || 0);

      if (!drawn.ok && Number(drawn.couponCount || 0) === 0) {
        logger.warn(
          "LINK_FETCH_BROWSER",
          `Coupon redeem failed reason=${drawn.reason || "FAIL"}`,
        );
        break;
      }
    }

    if (couponCount > 0) {
      logger.info(
        "LINK_FETCH_BROWSER",
        `Redeemed ${couponCount} coupon(s) → ${batchUc} UC`,
      );
    }

    return { batchUc, couponCount };
  }

  _isTargetClosedError(error) {
    const msg = String(error?.message || error || "").toLowerCase();
    return (
      msg.includes("has been closed") ||
      msg.includes("target closed") ||
      msg.includes("browser has been closed") ||
      msg.includes("context or browser has been closed") ||
      msg.includes("target page, context or browser has been closed")
    );
  }

  async fetchShortLinkForPlayerId(playerId, options = {}) {
    return this._withExclusive(async () => {
      const { sessionToken, account = null, shouldAbort = () => false } =
        options;
      if (!sessionToken) {
        return { ok: false, reason: "NO_SESSION_TOKEN" };
      }

      const maxAttempts = 3;
      let lastResult = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (shouldAbort()) {
          return { ok: false, reason: "ABORTED" };
        }

        try {
          await this.ensureAlive();
          const deviceId = await this.injectSessionToken(sessionToken);
          lastResult = await this._runFetchFlow(playerId, {
            shouldAbort,
            account: { ...account, midas_device_id: deviceId },
          });
        } catch (error) {
          if (error?.code === "ABORTED" || error?.message === "ABORTED") {
            return { ok: false, reason: "ABORTED" };
          }
          logger.error(
            "LINK_FETCH_BROWSER",
            `fetchShortLinkForPlayerId error: ${error.message}`,
          );
          if (this._isTargetClosedError(error) && attempt < maxAttempts) {
            logger.warn(
              "LINK_FETCH_BROWSER",
              `Browser closed mid-fetch — revive + retry (${attempt}/${maxAttempts})`,
            );
            await this.revive();
            continue;
          }
          return {
            ok: false,
            reason: this._isTargetClosedError(error)
              ? "BROWSER_CLOSED"
              : "BROWSER_ERROR",
            msg: error.message,
          };
        }

        if (lastResult?.ok) return lastResult;
        if (lastResult?.reason === "ABORTED") return lastResult;

        if (
          lastResult?.reason === "BROWSER_ERROR" &&
          this._isTargetClosedError({ message: lastResult.msg }) &&
          attempt < maxAttempts
        ) {
          await this.revive();
          continue;
        }

        return lastResult;
      }

      return (
        lastResult || {
          ok: false,
          reason: "BROWSER_CLOSED",
          msg: "Browser closed after retries",
        }
      );
    });
  }

  async _runFetchFlow(playerId, { shouldAbort, account }) {
    const page = this.page;

    const checkAbort = () => {
      if (shouldAbort()) {
        const err = new Error("ABORTED");
        err.code = "ABORTED";
        throw err;
      }
    };

    try {
      checkAbort();
      logger.info(
        "LINK_FETCH_BROWSER",
        `Navigating buy/pubgm for player=${playerId}`,
      );

      const saasLoginPromise = page
        .waitForResponse(
          (res) =>
            res.url().includes("/interface/getSaasLoginData") &&
            res.request().method() === "GET",
          { timeout: LINK_FETCH_SAAS_LOGIN_WAIT_MS },
        )
        .catch(() => null);

      await page.goto(MIDAS_BUY_PUBGM_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });

      const saasRes = await saasLoginPromise;
      if (!saasRes) {
        return { ok: false, reason: "SAAS_LOGIN_TIMEOUT" };
      }
      const saasJson = await saasRes.json().catch(() => null);
      if (!saasJson || Number(saasJson.ret) !== 0) {
        return { ok: false, reason: "SAAS_LOGIN_FAILED" };
      }
      if (!saasJson?.data?.user) {
        logger.warn(
          "LINK_FETCH_BROWSER",
          "getSaasLoginData user=null — session expired",
        );
        return { ok: false, reason: "SESSION_EXPIRED" };
      }
      logger.info(
        "LINK_FETCH_BROWSER",
        `getSaasLoginData ok uid=${saasJson.data.user.uid || "—"}`,
      );

      checkAbort();
      const ui = await this._waitForPlayerSwitchUi(page, 30000);
      if (!ui) {
        return { ok: false, reason: "SWITCH_BTN_NOT_FOUND" };
      }

      const form = await this._openPlayerIdForm(page, ui, shouldAbort);
      if (!form) {
        return { ok: false, reason: "SWITCH_BTN_NOT_FOUND" };
      }

      checkAbort();
      await form.input.click({ timeout: 5000, force: true }).catch(() => { });
      await form.input.fill("");
      await form.input.fill(String(playerId));
      logger.info("LINK_FETCH_BROWSER", "Filled player id, clicking OK");

      const getCharacPromise = page
        .waitForResponse(
          (res) =>
            res.url().includes("/interface/getCharac") &&
            res.request().method() === "POST",
          { timeout: 30000 },
        )
        .catch(() => null);

      await this._confirmPlayerIdForm(form);

      const getCharacRes = await getCharacPromise;
      if (!getCharacRes) {
        return { ok: false, reason: "GETCHARAC_TIMEOUT" };
      }
      const getCharacJson = await getCharacRes.json().catch(() => null);
      if (!getCharacJson || Number(getCharacJson.ret) !== 0) {
        return {
          ok: false,
          reason: "INVALID_PLAYER_ID",
          msg: getCharacJson?.msg || null,
        };
      }

      const characName = getCharacJson?.info?.charac_name
        ? String(getCharacJson.info.charac_name)
        : null;
      logger.info(
        "LINK_FETCH_BROWSER",
        `getCharac ok name=${characName || "—"}`,
      );
      checkAbort();
      // getCharac returns the player's game openid, which is the user_id help
      // events are keyed on. The account's own openid lists nothing.
      const playerOpenid = String(getCharacJson?.info?.openid || "");
      const fetchAccount = {
        ...account,
        player_id: String(playerId),
        midas_uid: String(
          saasJson?.data?.user?.uid || account?.midas_uid || "",
        ),
        openid:
          playerOpenid ||
          String(account?.openid || saasJson?.data?.user?.openid || ""),
        zoneid: String(getCharacJson?.info?.zoneid || account?.zoneid || "1"),
      };
      logger.info(
        "LINK_FETCH_BROWSER",
        `Player identity openid=${playerOpenid || "—"} muid=${fetchAccount.midas_uid || "—"}`,
      );

      // Redeem any coupons via HTTP; if none, go straight to short_link attempts.
      const redeem = await this._redeemPendingCoupons(
        fetchAccount,
        playerId,
        shouldAbort,
        null,
      );

      // Fast path: an existing help event is all short_link needs, and it does
      // not depend on the activity SPA rendering anything.
      const httpAttempt = await this._shortLinkViaHttp(
        fetchAccount,
        playerId,
        characName,
      );
      let shortLink = httpAttempt.shortLink;
      if (shortLink) {
        logger.info("LINK_FETCH_BROWSER", `Got short_link ${shortLink}`);
        return {
          ok: true,
          shortLink,
          characName,
          batchUc: redeem.batchUc,
          couponCount: redeem.couponCount,
        };
      }

      // An unfinished help that is already past expire must not be wrapped,
      // and the activity page would only share that same dead event.
      if (httpAttempt.helpExpired) {
        logger.warn(
          "LINK_FETCH_BROWSER",
          `Help expired for player=${playerId} (list=${httpAttempt.listCount}) — failing fetch`,
        );
        return {
          ok: false,
          reason: "HELP_EXPIRED",
          characName,
          batchUc: redeem.batchUc,
          couponCount: redeem.couponCount,
        };
      }

      // The list is authoritative: no event below its max means the player has
      // nothing shareable right now, so the activity page cannot help either.
      if (httpAttempt.listOk && !httpAttempt.hasFetchable) {
        logger.warn(
          "LINK_FETCH_BROWSER",
          `No active help event for player=${playerId} (list=${httpAttempt.listCount}) — failing fast`,
        );
        return {
          ok: false,
          reason: "NO_ACTIVE_HELP_EVENT",
          characName,
          batchUc: redeem.batchUc,
          couponCount: redeem.couponCount,
        };
      }

      const identityWatch = this._watchActivityIdentity(page);
      const firstCouponQuery = this._waitForQueryLuckCoupon(page, 25000);
      await this._gotoActivityPage(page, shouldAbort);
      const couponRes = await firstCouponQuery;
      if (couponRes) {
        logger.info("LINK_FETCH_BROWSER", "Activity QueryLuckCoupon received");
      } else {
        logger.warn(
          "LINK_FETCH_BROWSER",
          "Activity QueryLuckCoupon missed — SPA may not have hydrated",
        );
      }

      await this._ensureActivityPlayer(page, playerId, shouldAbort);

      // The activity renders in whatever language MidasBuy picks for the server
      // IP (production served Portuguese), so buttons are matched by inventory
      // instead of a fixed text list.
      let buttons = await this._activityButtons(page);
      for (let wait = 0; wait < 5; wait++) {
        if (this._pickShareCandidates(buttons).length) break;
        await sleep(3000);
        buttons = await this._activityButtons(page);
      }
      this._logActivityButtons(buttons);

      identityWatch.stop();
      const pageIdentity = identityWatch.identity;
      logger.info(
        "LINK_FETCH_BROWSER",
        `Activity identity user=${pageIdentity.userId || "—"} muid=${pageIdentity.muid || "—"} ` +
        `player=${pageIdentity.playerId || "—"} help=${pageIdentity.mpHelpId || "—"}`,
      );

      let candidates = this._pickShareCandidates(buttons);
      if (!candidates.length) {
        const bodyText = await page
          .locator("body")
          .innerText()
          .then((t) => t.replace(/\s+/g, " ").slice(0, 600))
          .catch(() => "");
        logger.warn(
          "LINK_FETCH_BROWSER",
          `No share candidate on activity page url=${page.url()} body="${bodyText}"`,
        );
      }

      for (
        let attempt = 1;
        attempt <= LINK_FETCH_SHORT_LINK_MAX_ATTEMPTS && !shortLink;
        attempt++
      ) {
        checkAbort();
        logger.info(
          "LINK_FETCH_BROWSER",
          `short_link attempt ${attempt}/${LINK_FETCH_SHORT_LINK_MAX_ATTEMPTS} candidates=${candidates.length}`,
        );

        for (const candidate of candidates) {
          checkAbort();
          const shortLinkPromise = page
            .waitForResponse(
              (res) =>
                res
                  .url()
                  .includes("/frontend/api/midasbuy/v1/common/short_link") &&
                res.request().method() === "POST",
              { timeout: SHARE_CANDIDATE_WAIT_MS },
            )
            .catch(() => null);

          const locator = page.locator(ACTIVITY_BUTTON_SELECTOR).nth(candidate.index);
          await locator.scrollIntoViewIfNeeded().catch(() => { });
          await locator.click({ timeout: 8000, force: true }).catch(() => { });

          const shortRes = await shortLinkPromise;
          if (shortRes) {
            const body = await shortRes.json().catch(() => null);
            if (body?.short_link) {
              shortLink = appendCopySuffix(body.short_link);
              logger.info(
                "LINK_FETCH_BROWSER",
                `short_link from button #${candidate.index} "${candidate.text}"`,
              );
              break;
            }
            logger.warn(
              "LINK_FETCH_BROWSER",
              `short_link response without link http=${shortRes.status()}`,
            );
          }
          // Close any share sheet the click opened before trying the next one.
          await page.keyboard.press("Escape").catch(() => { });
          await sleep(500);
        }

        if (!shortLink && attempt < LINK_FETCH_SHORT_LINK_MAX_ATTEMPTS) {
          await page.reload({
            waitUntil: "domcontentloaded",
            timeout: 60000,
          });
          await sleep(4000);
          buttons = await this._activityButtons(page);
          candidates = this._pickShareCandidates(buttons);
        }
      }

      // Clicking Share creates the help event, so retry the HTTP build — this
      // time the page identity may also expose the id directly.
      if (!shortLink) {
        const identityMatchesTarget =
          !pageIdentity.playerId || pageIdentity.playerId === String(playerId);
        const helpAccount = {
          ...fetchAccount,
          openid:
            (identityMatchesTarget && pageIdentity.userId) ||
            fetchAccount.openid,
          midas_uid:
            (identityMatchesTarget && pageIdentity.muid) ||
            fetchAccount.midas_uid,
        };

        if (identityMatchesTarget && pageIdentity.mpHelpId) {
          logger.info(
            "LINK_FETCH_BROWSER",
            `Using mp_help_id from activity page ${pageIdentity.mpHelpId}`,
          );
          const created = await shortLinkApi.createShortLinkFromHelp(
            helpAccount,
            {
              mpHelpId: pageIdentity.mpHelpId,
              characName: characName || "Player",
              expireAt: null,
            },
          );
          if (created.ok && created.shortLink) {
            shortLink = created.shortLink;
          }
        }

        if (!shortLink) {
          const retry = await this._shortLinkViaHttp(
            helpAccount,
            playerId,
            characName,
          );
          if (retry.helpExpired) {
            logger.warn(
              "LINK_FETCH_BROWSER",
              `Help expired for player=${playerId} after activity retry — failing fetch`,
            );
            return {
              ok: false,
              reason: "HELP_EXPIRED",
              characName,
              batchUc: redeem.batchUc,
              couponCount: redeem.couponCount,
            };
          }
          shortLink = retry.shortLink;
        }
      }

      if (!shortLink) {
        return {
          ok: false,
          reason: "SHORT_LINK_FETCH_FAILED",
          characName,
          batchUc: redeem.batchUc,
          couponCount: redeem.couponCount,
        };
      }

      logger.info("LINK_FETCH_BROWSER", `Got short_link ${shortLink}`);
      return {
        ok: true,
        shortLink,
        characName,
        batchUc: redeem.batchUc,
        couponCount: redeem.couponCount,
      };
    } catch (error) {
      if (error?.code === "ABORTED" || error?.message === "ABORTED") {
        return { ok: false, reason: "ABORTED" };
      }
      if (this._isTargetClosedError(error)) {
        throw error;
      }
      logger.error(
        "LINK_FETCH_BROWSER",
        `_runFetchFlow error: ${error.message}`,
      );
      return { ok: false, reason: "BROWSER_ERROR", msg: error.message };
    }
  }

  async _closeInternal() {
    try {
      if (this.page) await this.page.close().catch(() => { });
    } catch (_) { }
    try {
      if (this.context) await this.context.close().catch(() => { });
    } catch (_) { }
    try {
      if (this.browser) await this.browser.close().catch(() => { });
    } catch (_) { }
    this.page = null;
    this.context = null;
    this.browser = null;
  }

  async close() {
    this._stopKeepalive();
    this._ready = false;
    await this._closeInternal();
  }
}

module.exports = new LinkFetchBrowserService();
