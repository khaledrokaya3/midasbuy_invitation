const axios = require("axios");
const schedule = require("node-schedule");
const logger = require("../utils/logger");

let job = null;

function start() {
  const url = process.env.MONEYTRACKER_SYNC_URL;
  const token = process.env.BOT_SYNC_TOKEN;
  if (!url || !token) {
    logger.info("MONEYTRACKER", "Sync scheduler disabled; endpoint/token not configured");
    return;
  }
  if (job) return;
  job = schedule.scheduleJob("*/1 * * * *", async () => {
    try {
      await axios.post(url.replace(/\/$/, "") + "/api/bot/sync", {}, {
        headers: { "X-Bot-Sync-Token": token },
        timeout: 30000,
      });
    } catch (error) {
      logger.error("MONEYTRACKER", `Bot sync failed: ${error.message}`);
    }
  });
  logger.info("MONEYTRACKER", "Bot sync scheduler started");
}

function stop() {
  if (job) job.cancel();
  job = null;
}

module.exports = { start, stop };
