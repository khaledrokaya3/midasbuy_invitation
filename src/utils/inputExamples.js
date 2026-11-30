const inputExamples = {
  amount: '100 USDT',
  amount_egp: '500 EGP',
  txid_crypto: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
  phone: '+2010123456789',
  url: 'https://www.midasbuy.com/...',
  free_links_count: '5',
  exchange_rate: '50',
  package_data: '50 15.99',
  package_name: 'Starter',
  package_links_count: '50',
  package_price_usd: '15.99',
  account_credentials: 'email:password',
  broadcast_message: 'Hello everyone!',
  adjust_usd: '10 or -5',
  adjust_egp: '500 or -100',
  email: 'user@example.com',
  free_trial_duration: '30m or 2h',
  free_trial_links: '200',
  setting_value: 'new value',
};

function getInputExample(field) {
  return inputExamples[field] || 'example';
}

module.exports = { getInputExample, inputExamples };