const locks = new Map();

class OperationInProgressError extends Error {
  constructor(key) {
    super("Operation already in progress");
    this.name = "OperationInProgressError";
    this.key = key;
    this.code = "OPERATION_IN_PROGRESS";
  }
}

async function withKeyLock(key, fn) {
  const lockKey = String(key);
  if (locks.has(lockKey)) {
    throw new OperationInProgressError(lockKey);
  }

  const marker = Promise.resolve();
  locks.set(lockKey, marker);
  try {
    return await fn();
  } finally {
    if (locks.get(lockKey) === marker) {
      locks.delete(lockKey);
    }
  }
}

function isOperationInProgress(error) {
  return error?.code === "OPERATION_IN_PROGRESS";
}

module.exports = {
  OperationInProgressError,
  withKeyLock,
  isOperationInProgress,
};
