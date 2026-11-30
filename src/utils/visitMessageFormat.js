const { t, tLang } = require("./i18n");

function tgEmoji(id, fallback) {
  return `<tg-emoji emoji-id="${id}">${fallback}</tg-emoji>`;
}

const VISIT_ICONS = {
  done: tgEmoji("5875150442110916703", "✅"),
  link: tgEmoji("5859270552153231910", "🔗"),
  user: tgEmoji("5974337635160691582", "💵"),
  person: tgEmoji("5850196098005606620", "👤"),
  uc: tgEmoji("6051059516437438467", "💎"),
  charge: tgEmoji("5848337579757278814", "💰"),
  id: tgEmoji("5888483347742597183", "🔤"),
  account: tgEmoji("5775893859569506205", "🃏"),
  progress: tgEmoji("5872890623593290366", "👀"),
  bonus: tgEmoji("5235989279024373566", "🎰"),
  bonusUc: tgEmoji("5962954743465645371", "💰"),
  duration: tgEmoji("5812407708720044584", "🕦"),
};

const CHARGE_UC_EMOJIS = [
  [8100, "5956461504533370871"],
  [3850, "5886589473323490057"],
  [1800, "5956245562167662777"],
  [660, "5956443658944255750"],
  [325, "5956542640760559038"],
  [60, "5956180042441562532"],
];

function formatChargeHtml(chargeLabel) {
  if (chargeLabel == null || chargeLabel === "" || chargeLabel === "-") {
    return "-";
  }
  const text = String(chargeLabel);
  const matches = [];
  for (const [amount, id] of CHARGE_UC_EMOJIS) {
    const index = text.search(new RegExp(`\\b${amount}\\b`));
    if (index >= 0) matches.push({ index, id, amount });
  }
  if (!matches.length) return "-";
  matches.sort((a, b) => a.index - b.index);
  return matches.map(({ id }) => tgEmoji(id, "💰")).join(" / ");
}

function formatVisitUsername(user) {
  const name = user?.username ? String(user.username).trim() : "";
  if (!name) return "-";
  return name.startsWith("@") ? name : `@${name}`;
}

function formatVisitFullName(user) {
  const name = user?.full_name ? String(user.full_name).trim() : "";
  return name;
}

function visitDoneVars({
  queueId,
  user,
  telegramId,
  charge,
  playerId,
  accountName,
  completed,
  total,
  couponCount,
  batchUc,
  remainingLinks,
  duration,
} = {}) {
  return {
    iconDone: VISIT_ICONS.done,
    iconLink: VISIT_ICONS.link,
    iconUser: VISIT_ICONS.user,
    iconPerson: VISIT_ICONS.person,
    iconUc: VISIT_ICONS.uc,
    iconCharge: VISIT_ICONS.charge,
    iconId: VISIT_ICONS.id,
    iconAccount: VISIT_ICONS.account,
    iconProgress: VISIT_ICONS.progress,
    iconBonus: VISIT_ICONS.bonus,
    iconBonusUc: VISIT_ICONS.bonusUc,
    iconDuration: VISIT_ICONS.duration,
    queueId: String(queueId ?? "-"),
    username: formatVisitUsername(user) || "-",
    fullName: formatVisitFullName(user),
    telegramId: String(telegramId || user?.telegram_id || "-"),
    charge: formatChargeHtml(charge),
    playerId: playerId || "-",
    accountName: accountName || "-",
    completed: String(completed ?? "-"),
    total: String(total ?? "-"),
    couponCount: String(Number(couponCount) || 0),
    batchUc: String(Number(batchUc) || 0),
    remainingLinks: remainingLinks == null ? "-" : String(remainingLinks),
    duration: duration || "-",
  };
}

function buildVisitDoneMessage(telegramId, payload) {
  return t(telegramId, "link.visit_done", visitDoneVars(payload));
}

function buildVisitDoneMessageEn(payload) {
  return tLang("en", "link.visit_done_admin", visitDoneVars(payload));
}

function buildUcCollectedMessage(telegramId, payload) {
  return t(telegramId, "link.uc_collected", visitDoneVars(payload));
}

function buildUcCollectedMessageEn(payload) {
  return tLang("en", "link.uc_collected", visitDoneVars(payload));
}

module.exports = {
  tgEmoji,
  VISIT_ICONS,
  formatChargeHtml,
  formatVisitUsername,
  formatVisitFullName,
  visitDoneVars,
  buildVisitDoneMessage,
  buildVisitDoneMessageEn,
  buildUcCollectedMessage,
  buildUcCollectedMessageEn,
};
