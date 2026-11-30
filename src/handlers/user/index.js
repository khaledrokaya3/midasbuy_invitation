// Changes: Task 2 — Moved linkHandler.register() to FIRST position so
// its bot.on('message') Midasbuy auto-detection listener fires before
// other handlers' message listeners (keyboard routing, deposit state, etc).

const linkHandler = require('./link');
const startHandler = require('./start');
const mainHandler = require('./main');
const depositHandler = require('./deposit');
const packageHandler = require('./package');
const statsHandler = require('./stats');
const referralHandler = require('./referral');
const gearupHandler = require('./gearup');
const playerIdLinkHandler = require('./playerIdLink');
const specialPackagesHandler = require('./specialPackages');

function register(bot) {
  linkHandler.register(bot);
  playerIdLinkHandler.register(bot);
  startHandler.register(bot);
  mainHandler.register(bot);
  depositHandler.register(bot);
  packageHandler.register(bot);
  specialPackagesHandler.register(bot);
  statsHandler.register(bot);
  referralHandler.register(bot);
  gearupHandler.register(bot);
}

module.exports = { register };
