const MESSAGE_MAX = 10;
const MESSAGE_WINDOW_MS = 20 * 1000;
const CALLBACK_MAX = 10;
const CALLBACK_WINDOW_MS = 20 * 1000;
const WARN_COOLDOWN_MS = 20 * 1000;
const UC_TOGGLE_COOLDOWN_MS = 60 * 1000;
const MAX_TRACKED_KEYS = 5000;

const windows = new Map();
const ucToggleAt = new Map();

function pruneHits(hits, now, windowMs) {
  while (hits.length && now - hits[0] > windowMs) {
    hits.shift();
  }
}

function maybeTrimMaps() {
  if (windows.size + ucToggleAt.size < MAX_TRACKED_KEYS) return;
  const now = Date.now();
  for (const [key, state] of windows) {
    if (!state.hits.length || now - state.hits[state.hits.length - 1] > 60 * 1000) {
      windows.delete(key);
    }
  }
  for (const [key, at] of ucToggleAt) {
    if (now - at > UC_TOGGLE_COOLDOWN_MS * 2) {
      ucToggleAt.delete(key);
    }
  }
}

function checkWindow(userId, kind, max, windowMs) {
  const id = String(userId || "");
  const key = `${kind}:${id}`;
  const now = Date.now();
  let state = windows.get(key);
  if (!state) {
    state = { hits: [], lastWarnAt: 0 };
    windows.set(key, state);
  }
  pruneHits(state.hits, now, windowMs);
  if (state.hits.length >= max) {
    const warn = now - state.lastWarnAt >= WARN_COOLDOWN_MS;
    if (warn) state.lastWarnAt = now;
    return { allowed: false, warn };
  }
  state.hits.push(now);
  maybeTrimMaps();
  return { allowed: true, warn: false };
}

function checkMessage(userId) {
  return checkWindow(userId, "msg", MESSAGE_MAX, MESSAGE_WINDOW_MS);
}

function checkCallback(userId) {
  return checkWindow(userId, "cb", CALLBACK_MAX, CALLBACK_WINDOW_MS);
}

function tryUcToggle(userId) {
  const id = String(userId || "");
  const now = Date.now();
  const last = ucToggleAt.get(id) || 0;
  const remainingMs = UC_TOGGLE_COOLDOWN_MS - (now - last);
  if (remainingMs > 0) {
    return {
      allowed: false,
      remainingSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    };
  }
  ucToggleAt.set(id, now);
  maybeTrimMaps();
  return { allowed: true, remainingSeconds: 0 };
}

function markUcToggle(userId) {
  ucToggleAt.set(String(userId || ""), Date.now());
  maybeTrimMaps();
}

module.exports = {
  checkMessage,
  checkCallback,
  tryUcToggle,
  markUcToggle,
};
