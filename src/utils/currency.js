function formatUsd(amount) {
  return `$${parseFloat(amount).toFixed(2)}`;
}

function formatEgp(amount) {
  return `${parseFloat(amount).toFixed(2)} EGP`;
}

module.exports = { formatUsd, formatEgp };