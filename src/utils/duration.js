function formatDurationLabel(minutes) {
  const m = Number(minutes) || 0;
  if (m <= 0) return "0m";
  if (m % 60 === 0) return `${m / 60}h`;
  if (m > 60) {
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return `${h}h ${rem}m`;
  }
  return `${m}m`;
}

module.exports = { formatDurationLabel };
