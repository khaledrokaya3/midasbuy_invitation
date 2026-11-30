/**
 * Legacy HelpInfo verifier — no longer used by the API visit engine.
 * Stub kept for any residual imports.
 */
class LinkProgressVerifierStub {
  clear() {}
  captureHelpInfo() {}
  getLastCaptured() {
    return null;
  }
  getCaptureHistory() {
    return [];
  }
  useHighestCaptured() {
    return null;
  }
  async refreshFromVisitedAccounts() {
    return null;
  }
  async verify() {
    return null;
  }
}

module.exports = new LinkProgressVerifierStub();
