const logger = require("../utils/logger");
const { LOGIN_RETRY_MAX } = require("../utils/constants");

const States = {
  INIT: "init",
  LOGIN_PENDING: "login_pending",
  AUTHENTICATING: "authenticating",
  AUTHENTICATED: "authenticated",
  ACTIVE_VISITING: "active_visiting",
  INVALID_SESSION: "invalid_session",
  RECOVERY_PENDING: "recovery_pending",
};

const VALID_TRANSITIONS = {
  [States.INIT]: [States.LOGIN_PENDING],
  [States.LOGIN_PENDING]: [States.AUTHENTICATING],
  [States.AUTHENTICATING]: [States.AUTHENTICATED, States.INVALID_SESSION],
  [States.AUTHENTICATED]: [States.ACTIVE_VISITING, States.INVALID_SESSION, States.RECOVERY_PENDING],
  [States.ACTIVE_VISITING]: [States.AUTHENTICATED, States.INVALID_SESSION, States.RECOVERY_PENDING],
  [States.INVALID_SESSION]: [States.LOGIN_PENDING],
  [States.RECOVERY_PENDING]: [],
};

class AccountStateMachine {
  constructor(accountId, email) {
    this.accountId = accountId;
    this.email = email;
    this.state = States.INIT;
    this.uid = null;
    this.token = null;
    this.cookies = null;
    this.loginRetryCount = 0;
    this.lastLoginAttemptAt = null;
  }

  transition(newState) {
    const allowed = VALID_TRANSITIONS[this.state];
    if (!allowed || !allowed.includes(newState)) {
      logger.warn(
        "STATE_MACHINE",
        `Invalid transition ${this.state} -> ${newState} for account ${this.email}`,
      );
      return false;
    }
    this.state = newState;
    logger.debug(
      "STATE_MACHINE",
      `Account ${this.email} transitioned to ${newState}`,
    );
    return true;
  }

  forceTransition(newState) {
    this.state = newState;
    logger.debug(
      "STATE_MACHINE",
      `Account ${this.email} force-transitioned to ${newState}`,
    );
  }

  markAuthenticated(uid, token, cookies) {
    this.uid = uid;
    this.token = token;
    this.cookies = cookies;
    this.loginRetryCount = 0;
    this.transition(States.AUTHENTICATED);
  }

  markInvalid() {
    this.loginRetryCount++;
    this.uid = null;
    this.token = null;
    this.cookies = null;
    this.transition(States.INVALID_SESSION);
  }

  canVisit() {
    return this.state === States.AUTHENTICATED;
  }

  canRefresh() {
    return (
      this.state === States.AUTHENTICATED ||
      this.state === States.ACTIVE_VISITING ||
      this.state === States.RECOVERY_PENDING
    );
  }

  isLoginable() {
    return (
      (this.state === States.INIT ||
        this.state === States.LOGIN_PENDING ||
        this.state === States.INVALID_SESSION) &&
      this.loginRetryCount < LOGIN_RETRY_MAX
    );
  }

  isBeyondRetryLimit() {
    return this.loginRetryCount >= LOGIN_RETRY_MAX;
  }

  startLoginAttempt() {
    this.lastLoginAttemptAt = Date.now();
    this.transition(States.AUTHENTICATING);
  }

  toJSON() {
    return {
      accountId: this.accountId,
      email: this.email,
      state: this.state,
      uid: this.uid,
      token: this.token,
      loginRetryCount: this.loginRetryCount,
      lastLoginAttemptAt: this.lastLoginAttemptAt,
    };
  }
}

module.exports = { AccountStateMachine, States };
