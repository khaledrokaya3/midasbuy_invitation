function formatUsersList(users) {
  let content = "USER LIST\n";
  content += "=".repeat(120) + "\n\n";

  for (const user of users) {
    const status =
      user.approved === 1 ? "Active" : user.approved === 2 ? "Blocked" : "Pending";
    const name = user.full_name || user.username || "N/A";
    const remaining = Number(user.remaining_links || 0);
    content +=
      `ID:${user.id} | TG:${user.telegram_id} | Name:${name} | ` +
      `USD:$${(user.balance_usd || 0).toFixed(2)} | ` +
      `EGP:${(user.balance_egp || 0).toFixed(2)} EGP | ` +
      `Links Remains:${remaining} | Status:${status}\n`;
  }

  return Buffer.from(content, "utf8");
}

function formatAccountsList(accounts) {
  let content = "ACCOUNTS LIST\n";
  content += "=".repeat(80) + "\n\n";

  for (const account of accounts) {
    let statusText = "Active";

    if (account.status === "recovery") {
      statusText = "Recovery: waiting daily UTC reset";
    } else if (account.status === "need_review") {
      statusText = "Need review (login fails)";
    } else if (account.status === "visit_review") {
      statusText = "Visit review";
    }

    content += `${account.email}:${account.password} | Used: ${
      account.usage_count || 0
    }/5 | ${statusText}\n`;
  }

  return Buffer.from(content, "utf8");
}

function formatDepositsList(deposits) {
  let content = "DEPOSITS HISTORY\n";
  content += "=".repeat(100) + "\n\n";

  for (const deposit of deposits) {
    const currencyLabel = (deposit.currency || "usd").toUpperCase();
    const amountDisplay =
      currencyLabel === "EGP"
        ? `${(deposit.egp_amount || deposit.amount).toFixed(2)} EGP`
        : `$${deposit.amount.toFixed(2)}`;
    content += `#${deposit.id} | Method:${deposit.method} | Amount:${amountDisplay} | Currency:${currencyLabel} | TxID:${deposit.tx_id || "N/A"} | Status:${deposit.status} | Date:${deposit.created_at}\n`;
  }

  return Buffer.from(content, "utf8");
}

function formatLinkUsageList(linkUsages) {
  let content = "LINK USAGE HISTORY\n";
  content += "=".repeat(100) + "\n\n";

  for (const usage of linkUsages) {
    const linkTruncated =
      usage.link.substring(0, 40) + (usage.link.length > 40 ? "..." : "");
    content += `#${usage.id} | Link:${linkTruncated} | Status:${usage.status} | Date:${usage.created_at}\n`;
  }

  return Buffer.from(content, "utf8");
}

function formatApplicationsList(applications) {
  let content = "PENDING APPLICATIONS\n";
  content += "=".repeat(60) + "\n\n";

  for (const app of applications) {
    content += `App ID:${app.id} | User TG:${app.telegram_id} | Status:${app.status} | Created:${app.created_at}\n`;
  }

  return Buffer.from(content, "utf8");
}

function formatQueueReport(poolStatus, queueStatus) {
  let content = "QUEUE STATUS REPORT\n";
  content += "=".repeat(80) + "\n\n";
  content += `Service: ${poolStatus.isRunning ? "Running" : "Down"}\n`;
  content += `Processing: ${poolStatus.isProcessing ? "Yes" : "Idle"}\n`;
  content += `Original: ${poolStatus.originalAuthenticatedSessions || 0}/${poolStatus.poolSize}\n`;
  content += `Temp tokens: ${poolStatus.tempAuthenticatedSessions || 0}/${poolStatus.loginEligibleCount || poolStatus.tempPoolSize || 0}\n`;
  content += `Total Ready Target: ${poolStatus.authenticatedSessions}/${poolStatus.totalSessionTarget || poolStatus.poolSize}\n`;
  content += `Login Queue: ${poolStatus.loginQueueSize} (active: ${poolStatus.activeLogins})\n`;
  content += `Link Queue: ${poolStatus.queueLength}\n\n`;
  content += `Queue Total: ${queueStatus.totalLinksInQueue}\n`;
  content += `Pending: ${queueStatus.pending}\n`;
  content += `Completed: ${queueStatus.completed}\n`;
  content += `Processing: ${queueStatus.processing}\n`;
  content += `Failed: ${queueStatus.failed}\n`;

  if (poolStatus.stateCounts) {
    content += "\nAccount State Counts:\n";
    for (const [state, count] of Object.entries(poolStatus.stateCounts)) {
      content += `  ${state}: ${count}\n`;
    }
  }

  if (poolStatus.sessions && poolStatus.sessions.length > 0) {
    content += "\nSession Details:\n";
    for (const session of poolStatus.sessions) {
      content += `  ${session.email} [${session.state}] (retries: ${session.loginRetryCount})\n`;
    }
  }

  return content;
}

function formatDepositExport(deposits, user) {
  let totalUsd = 0;
  let totalEgp = 0;
  for (const d of deposits) {
    if (d.currency === "egp") {
      totalEgp += d.egp_amount || d.amount;
    } else {
      totalUsd += d.amount;
    }
  }

  const now = new Date().toISOString().replace("T", " ").replace("Z", "");
  let content = `DEPOSIT HISTORY — @${user.username || "N/A"} (ID: ${user.telegram_id})\n`;
  content += `Generated: ${now}\n`;
  content += "─".repeat(45) + "\n";
  content += `Total Deposits: ${deposits.length}\n`;
  content += `Total USD Deposited: $${totalUsd.toFixed(2)}\n`;
  content += `Total EGP Deposited: ${totalEgp.toFixed(2)} EGP\n`;
  content += "─".repeat(45) + "\n\n";

  for (let i = 0; i < deposits.length; i++) {
    const d = deposits[i];
    const currencyLabel = (d.currency || "usd").toUpperCase();
    const amountDisplay =
      currencyLabel === "EGP"
        ? `${(d.egp_amount || d.amount).toFixed(2)} EGP`
        : `$${d.amount.toFixed(2)}`;
    const statusIcon =
      d.status === "paid" ? "✅" : d.status === "cancelled" ? "❌" : "🕦";
    content += `#${i + 1} | ${d.method} | ${amountDisplay} ${currencyLabel} | ${statusIcon} ${d.status} | ${d.created_at}\n`;
    content += `    TX: ${d.tx_id || "N/A"}\n\n`;
  }

  return content;
}

/**
 * Free-trial usage export: one section per free-trial run (all history).
 * Rows with the same free_trial_run_id are one trial; legacy rows (no run id)
 * are split by a 6-hour gap into sessions.
 *
 * @param {Array<{ created_at: any, free_trial_run_id?: any }>} rows
 * @param {{ username?: string, telegram_id?: string }} user
 * @param {Map<number, { started_at?: any, ends_at?: any, ended_at?: any, link_limit?: any }>} [runsById]
 */
function formatFreeTrialUsageExport(rows, user, runsById = new Map()) {
  const line = "─".repeat(45);
  let content = `FREE TRIAL USAGE — @${user.username || "N/A"} (ID: ${user.telegram_id})\n\n`;

  if (!rows.length) {
    content += "(no free trial usage)\n";
    return content;
  }

  function toDate(value) {
    if (!value) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    if (
      typeof value === "string" &&
      !value.endsWith("Z") &&
      !value.includes("T")
    ) {
      const d = new Date(String(value).replace(" ", "T") + "Z");
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatGenerated(d) {
    if (!d) return "N/A";
    return d.toISOString().replace("T", " ").replace("Z", "");
  }

  const byRun = new Map();
  const legacy = [];
  for (const row of rows) {
    const d = toDate(row.created_at);
    if (!d) continue;
    const runId = Number(row.free_trial_run_id || 0);
    if (runId > 0) {
      if (!byRun.has(runId)) byRun.set(runId, []);
      byRun.get(runId).push(d);
    } else {
      legacy.push(d);
    }
  }

  const sections = [];

  for (const [runId, times] of byRun.entries()) {
    times.sort((a, b) => a - b);
    const run = runsById.get(runId);
    const generatedAt = toDate(run?.started_at) || times[0];
    sections.push({
      sortAt: generatedAt,
      generatedAt,
      count: times.length,
      runId,
    });
  }

  legacy.sort((a, b) => a - b);
  const SESSION_GAP_MS = 6 * 60 * 60 * 1000;
  let legacySession = null;
  for (const d of legacy) {
    if (
      !legacySession ||
      d.getTime() - legacySession.lastAt.getTime() > SESSION_GAP_MS
    ) {
      legacySession = { firstAt: d, lastAt: d, count: 1 };
      sections.push({
        sortAt: d,
        generatedAt: d,
        countRef: legacySession,
        isLegacy: true,
      });
    } else {
      legacySession.count += 1;
      legacySession.lastAt = d;
    }
  }

  for (const section of sections) {
    if (section.isLegacy && section.countRef) {
      section.count = section.countRef.count;
      section.generatedAt = section.countRef.firstAt;
      section.sortAt = section.countRef.firstAt;
    }
  }

  sections.sort((a, b) => a.sortAt - b.sortAt);

  for (const section of sections) {
    content += `${line}\n`;
    content += `Generated: ${formatGenerated(section.generatedAt)}\n`;
    content += `${line}\n`;
    content += `links: ${section.count}\n\n`;
  }

  return content;
}

module.exports = {
  formatUsersList,
  formatAccountsList,
  formatDepositsList,
  formatLinkUsageList,
  formatApplicationsList,
  formatQueueReport,
  formatDepositExport,
  formatFreeTrialUsageExport,
};
