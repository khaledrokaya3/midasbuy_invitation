const axios = require('axios');
const crypto = require('crypto');
const { getDatabase } = require('../database/db');
const settingsService = require('./settingsService');
const logger = require('../utils/logger');

class PaymentService {
  async verifyBinancePay(orderId, amount) {
    try {
      const credentials = await settingsService.getPaymentAPICredentials();
      const apiKey = credentials.binance_api_key;
      const apiSecret = credentials.binance_api_secret;

      if (!apiKey || !apiSecret || apiKey === 'not_set' || apiSecret === 'not_set') {
        logger.warn('PAYMENT', 'Binance credentials not configured');
        return { verified: false, error: 'Payment gateway not configured' };
      }

      const timestamp = Date.now();
      const params = {
        orderId: orderId,
        timestamp: timestamp,
        recvWindow: 60000,
      };

      const queryString = new URLSearchParams(params).toString();
      const signature = crypto
        .createHmac('sha256', apiSecret)
        .update(queryString)
        .digest('hex');

      params.signature = signature;

      const response = await axios.get('https://api.binance.com/sapi/v1/pay/transactions', {
        params: params,
        headers: { 'X-MBX-APIKEY': apiKey },
        timeout: 10000,
      });

      const transactions = response.data || [];
      const transaction = transactions.find(
        (t) => t.orderId === orderId.toString() && parseFloat(t.amount) === parseFloat(amount)
      );

      if (transaction && transaction.status === 'SUCCESS') {
        logger.info('PAYMENT', `Binance Pay verified: ${orderId}`);
        return { verified: true, txId: transaction.transactionId, transactionData: transaction };
      }

      return { verified: false, error: 'Transaction not found or not completed' };
    } catch (error) {
      logger.error('PAYMENT', `Binance verification error: ${error.message}`);
      return { verified: false, error: error.message };
    }
  }

  async verifyBinanceDeposit(txId, amount) {
    try {
      const credentials = await settingsService.getPaymentAPICredentials();
      const apiKey = credentials.binance_api_key;
      const apiSecret = credentials.binance_api_secret;

      if (!apiKey || !apiSecret || apiKey === 'not_set' || apiSecret === 'not_set') {
        logger.warn('PAYMENT', 'Binance credentials not configured');
        return { verified: false, error: 'Payment gateway not configured' };
      }

      const timestamp = Date.now();
      const startTime = Date.now() - 24 * 60 * 60 * 1000;

      const params = {
        coin: 'USDT',
        status: 1,
        startTime: startTime,
        timestamp: timestamp,
        recvWindow: 60000,
      };

      const queryString = Object.keys(params)
        .map((key) => `${key}=${params[key]}`)
        .join('&');

      const signature = crypto
        .createHmac('sha256', apiSecret)
        .update(queryString)
        .digest('hex');

      const response = await axios.get(
        `https://api.binance.com/sapi/v1/capital/deposit/hisrec?${queryString}&signature=${signature}`,
        {
          headers: { 'X-MBX-APIKEY': apiKey },
          timeout: 10000,
        }
      );

      const deposits = response.data || [];
      const deposit = deposits.find(
        (d) =>
          d.txId === txId &&
          parseFloat(d.amount) === parseFloat(amount) &&
          d.status === 1 &&
          (d.network === 'TRX' || d.network === 'BSC')
      );

      if (deposit) {
        logger.info('PAYMENT', `Binance deposit verified: ${txId} (${deposit.network})`);
        return {
          verified: true,
          txId: deposit.txId,
          network: deposit.network,
          amount: deposit.amount,
          address: deposit.address,
        };
      }

      return { verified: false, error: 'Deposit not found or not confirmed' };
    } catch (error) {
      logger.error('PAYMENT', `Binance deposit verification error: ${error.message}`);
      return { verified: false, error: error.message };
    }
  }

  async verifyBybitDeposit(txId, amount) {
    try {
      const credentials = await settingsService.getPaymentAPICredentials();
      const bybitApiKey = credentials.bybit_api_key;
      const bybitApiSecret = credentials.bybit_api_secret;

      if (!bybitApiKey || !bybitApiSecret || bybitApiKey === 'not_set' || bybitApiSecret === 'not_set') {
        logger.warn('PAYMENT', 'Bybit credentials not configured');
        return { verified: false, error: 'Payment gateway not configured' };
      }

      const timestamp = Date.now().toString();
      const recvWindow = '60000';

      const queryString = `coin=USDT&limit=50`;

      const signaturePayload = timestamp + bybitApiKey + recvWindow + queryString;
      const signature = crypto
        .createHmac('sha256', bybitApiSecret)
        .update(signaturePayload)
        .digest('hex');

      const response = await axios.get(
        `https://api.bybit.com/v5/asset/deposit/query-internal-record?${queryString}`,
        {
          headers: {
            'X-BAPI-API-KEY': bybitApiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-SIGN': signature,
            'X-BAPI-RECV-WINDOW': recvWindow,
          },
          timeout: 10000,
        }
      );

      if (response.data.retCode === 0) {
        const deposits = response.data.result.rows || [];
        const deposit = deposits.find(
          (d) =>
            d.txID === txId &&
            parseFloat(d.amount) === parseFloat(amount) &&
            d.status === 2
        );

        if (deposit) {
          logger.info('PAYMENT', `Bybit deposit verified: ${txId}`);
          return {
            verified: true,
            txId: deposit.txID,
            amount: deposit.amount,
            id: deposit.id,
          };
        }
      }

      return { verified: false, error: 'Deposit not found or not confirmed' };
    } catch (error) {
      logger.error('PAYMENT', `Bybit verification error: ${error.message}`);
      return { verified: false, error: error.message };
    }
  }

  async verifyVodafone(phone, amount, invoiceCreatedAt) {
    try {
      const db = getDatabase();

      const invoiceTime = new Date(invoiceCreatedAt);
      const now = new Date();
      const timeDiffMinutes = (now - invoiceTime) / (1000 * 60);

      if (timeDiffMinutes > 20) {
        return { verified: false, error: 'Invoice expired' };
      }

      const sms = await db.one(
        `SELECT TOP 1 * FROM vodafone_messages 
         WHERE phone = ? AND amount = ? AND status = 'pending' 
         AND created_at >= DATEADD(MINUTE, -5, CAST(? AS DATETIME2))
         ORDER BY created_at DESC`,
        [phone, amount, invoiceCreatedAt]
      );

      if (sms) {
        await db.exec('UPDATE vodafone_messages SET status = \'approved\' WHERE id = ?', [sms.id]);
        logger.info('PAYMENT', `Vodafone verified: ${phone}, amount: ${amount}`);
        return { verified: true, smsId: sms.id, phone: sms.phone, amount: sms.amount };
      }

      return { verified: false, error: 'No matching Vodafone Cash message found' };
    } catch (error) {
      logger.error('PAYMENT', `Vodafone verification error: ${error.message}`);
      return { verified: false, error: error.message };
    }
  }

  async createDeposit(userId, method, amount, currency = 'usd') {
    try {
      const db = getDatabase();
      const insertResult = await db.exec(
        'INSERT INTO deposits (user_id, method, amount, status, currency) VALUES (?, ?, ?, ?, ?)',
        [userId, method, amount, 'pending', currency]
      );

      return { id: Number(insertResult.lastInsertRowid) };
    } catch (error) {
      logger.error('PAYMENT', `Create deposit error: ${error.message}`);
      throw error;
    }
  }

  async confirmDeposit(depositId, txId, status = 'paid') {
    try {
      const db = getDatabase();

      const deposit = await db.one('SELECT user_id, amount, currency FROM deposits WHERE id = ?', [depositId]);
      if (!deposit) throw new Error('Deposit not found');

      const updateResult = await db.exec(
        "UPDATE deposits SET status = ?, tx_id = ? WHERE id = ? AND status IN ('pending', 'pending_review')",
        [status, txId, depositId],
      );
      if (!updateResult.changes) {
        throw new Error('Deposit already processed');
      }

      logger.info('PAYMENT', `Deposit confirmed: ${depositId}, amount: ${deposit.amount}, currency: ${deposit.currency}`);
      return deposit;
    } catch (error) {
      logger.error('PAYMENT', `Confirm deposit error: ${error.message}`);
      throw error;
    }
  }

  async cancelDeposit(depositId) {
    try {
      const db = getDatabase();
      await db.exec(
        "UPDATE deposits SET status = ? WHERE id = ? AND status = 'pending'",
        ['cancelled', depositId],
      );
      logger.info('PAYMENT', `Deposit cancelled: ${depositId}`);
    } catch (error) {
      logger.error('PAYMENT', `Cancel deposit error: ${error.message}`);
      throw error;
    }
  }

  async getDeposit(depositId) {
    try {
      const db = getDatabase();
      return await db.one('SELECT * FROM deposits WHERE id = ?', [depositId]);
    } catch (error) {
      logger.error('PAYMENT', `Get deposit error: ${error.message}`);
      throw error;
    }
  }

  setInvoiceExpiry(depositId, minutes = 20) {
    return setTimeout(() => {
      (async () => {
        try {
          const deposit = await this.getDeposit(depositId);
          if (deposit && deposit.status === 'pending') {
            await this.cancelDeposit(depositId);
            logger.info('PAYMENT', `Invoice ${depositId} expired and marked as cancelled`);
          }
        } catch (error) {
          logger.error('PAYMENT', `Expiry handler error: ${error.message}`);
        }
      })();
    }, minutes * 60 * 1000);
  }
}

module.exports = new PaymentService();
