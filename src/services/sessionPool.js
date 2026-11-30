/**
 * Visit pool removed — stub kept so loginWorker / legacy imports stay safe.
 * All methods are no-ops or empty returns.
 */
class SessionPoolStub {
  constructor() {
    this.sessions = new Map();
  }

  setLoginWorker() {}
  setBot() {}
  setOnSessionAdded() {}
  setMaxSessions() {}
  getMaxSessions() {
    return 0;
  }

  size() {
    return 0;
  }

  authenticatedSize() {
    return 0;
  }

  get() {
    return null;
  }

  has() {
    return false;
  }

  async createEmptyBrowser() {
    throw new Error("Visit pool removed — createEmptyBrowser is unavailable");
  }

  async injectAccount() {
    throw new Error("Visit pool removed — injectAccount is unavailable");
  }

  detach() {
    return null;
  }

  remove() {
    return false;
  }

  async closeAll() {}

  getAuthenticatedSessions() {
    return [];
  }

  async getAllSessionsInfo() {
    return [];
  }
}

module.exports = new SessionPoolStub();
