const logger = require('./logger');

class SchedulerService {
  constructor() {
    this.jobs = [];
  }

  stopAll() {
    for (const job of this.jobs) {
      job.cancel();
    }
    logger.info('SCHEDULER', 'All scheduled jobs cancelled');
  }
}

module.exports = new SchedulerService();