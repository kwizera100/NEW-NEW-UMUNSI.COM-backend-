const crypto = require('crypto');

/**
 * MTN Rwanda MoMo (Mobile Money) Collections API Service
 *
 * MTN MoMo does NOT return a checkout URL — instead it pushes a USSD prompt
 * to the customer's phone. The customer approves on their phone, and we poll
 * the transaction status.
 *
 * Live endpoints (Rwanda):
 *   Token:        https://proxy.momoapi.mtn.co.rw/collection/token/
 *   RequestToPay: https://proxy.momoapi.mtn.co.rw/collection/v1_0/requesttopay
 *   Get status:   https://proxy.momoapi.mtn.co.rw/collection/v1_0/requesttopay/{referenceId}
 *
 * Required environment variables (set in .env):
 *   MTN_COLLECTION_SUBSCRIPTION_KEY  - Ocp-Apim-Subscription-Key
 *   MTN_API_USER                     - API user UUID from the developer portal
 *   MTN_API_KEY                      - API key for that API user
 *   MTN_TARGET_ENVIRONMENT           - "mtnrwanda" (case-sensitive)
 *   MTN_BASE_URL                     - https://proxy.momoapi.mtn.co.rw (default)
 */
class MomoService {
  constructor() {
    this.baseUrl = (process.env.MTN_BASE_URL || 'https://proxy.momoapi.mtn.co.rw').replace(/\/$/, '');
    this.subscriptionKey = process.env.MTN_COLLECTION_SUBSCRIPTION_KEY;
    this.apiUser = process.env.MTN_API_USER;
    this.apiKey = process.env.MTN_API_KEY;
    this.targetEnvironment = process.env.MTN_TARGET_ENVIRONMENT || 'mtnrwanda';
    this._accessToken = null;
    this._tokenExpiresAt = 0;

    if (!this.subscriptionKey || !this.apiUser || !this.apiKey) {
      console.warn('MTN MoMo credentials not fully configured. Set MTN_COLLECTION_SUBSCRIPTION_KEY, MTN_API_USER, MTN_API_KEY in .env');
    }
  }

  async getAccessToken() {
    const now = Date.now();
    if (this._accessToken && this._tokenExpiresAt - now > 60000) {
      return this._accessToken;
    }
    if (!this.subscriptionKey || !this.apiUser || !this.apiKey) {
      throw new Error('MTN MoMo credentials are not configured');
    }

    const basicAuth = Buffer.from(`${this.apiUser}:${this.apiKey}`).toString('base64');
    const response = await fetch(`${this.baseUrl}/collection/token/`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': this.subscriptionKey,
        'Authorization': `Basic ${basicAuth}`,
        'X-Target-Environment': this.targetEnvironment,
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`MTN token request failed: HTTP ${response.status} ${text}`);
    }

    const data = await response.json();
    const token = data.access_token;
    if (!token) throw new Error('MTN token response did not contain access_token');

    const expiresIn = data.expires_in || 3600;
    this._accessToken = token;
    this._tokenExpiresAt = now + expiresIn * 1000;
    return token;
  }

  generateReferenceId() {
    return crypto.randomUUID();
  }

  /**
   * Push a USSD payment prompt to the customer's phone.
   * Returns { success, referenceId, status: 'PENDING' }
   */
  async requestToPay({ referenceId, amount, msisdn, externalId, payerMessage, payeeNote }) {
    if (!referenceId) throw new Error('referenceId is required (UUID)');
    if (!amount || amount < 100) throw new Error('Amount must be at least 100 RWF');
    if (!msisdn || !/^250[37]\d{8}$/.test(msisdn)) {
      throw new Error('Invalid msisdn. Must be 2507XXXXXXXX (MTN) or 2503XXXXXXXX (Airtel)');
    }

    const token = await this.getAccessToken();
    const payload = {
      amount: String(amount),
      currency: 'RWF',
      externalId: String(externalId || referenceId).slice(0, 20),
      payer: { partyIdType: 'MSISDN', partyId: String(msisdn) },
      payerMessage: String(payerMessage || 'Payment').replace(/[^\x20-\x7E]/g, '').slice(0, 100),
      payeeNote: String(payeeNote || 'Umunsi.com').replace(/[^\x20-\x7E]/g, '').slice(0, 100),
    };

    const response = await fetch(`${this.baseUrl}/collection/v1_0/requesttopay`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'X-Reference-Id': referenceId,
        'X-Target-Environment': this.targetEnvironment,
        'Ocp-Apim-Subscription-Key': this.subscriptionKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });

    // 202 Accepted = request queued, pending customer approval on phone
    if (response.status === 202 || response.ok) {
      return { success: true, referenceId, status: 'PENDING' };
    }
    const text = await response.text().catch(() => '');
    const err = new Error(`MTN requestToPay failed: HTTP ${response.status} ${text}`);
    err.status = response.status;
    throw err;
  }

  /**
   * Poll transaction status. MTN statuses: PENDING, SUCCESSFUL, FAILED, TIMEOUT, REJECTED
   * Returns { status: 'SUCCESS' | 'FAILED' | 'PENDING', ... }
   */
  async checkPaymentStatus(referenceId) {
    if (!referenceId) throw new Error('referenceId is required');
    const token = await this.getAccessToken();

    const response = await fetch(`${this.baseUrl}/collection/v1_0/requesttopay/${referenceId}`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'X-Target-Environment': this.targetEnvironment,
        'Ocp-Apim-Subscription-Key': this.subscriptionKey,
      },
      signal: AbortSignal.timeout(15000),
    });

    if (response.status === 404) {
      return { success: true, referenceId, status: 'PENDING', mtnStatus: 'PENDING' };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`MTN status check failed: HTTP ${response.status} ${text}`);
    }

    const data = await response.json().catch(() => ({}));
    const mtnStatus = String(data.status || 'PENDING').toUpperCase();
    let status;
    if (mtnStatus === 'SUCCESSFUL') status = 'SUCCESS';
    else if (['FAILED', 'TIMEOUT', 'REJECTED'].includes(mtnStatus)) status = 'FAILED';
    else status = 'PENDING';

    return {
      success: true,
      referenceId,
      status,
      mtnStatus,
      amount: data.amount ? parseInt(data.amount, 10) : null,
      currency: data.currency || 'RWF',
      financialTransactionId: data.financialTransactionId || null,
      reason: data.reason || null,
    };
  }

  async getDisbursementToken() {
    const now = Date.now();
    if (this._disbToken && this._disbTokenExpiresAt - now > 60000) {
      return this._disbToken;
    }
    const key = process.env.MTN_DISBURSEMENT_SUBSCRIPTION_KEY;
    if (!key || !this.apiUser || !this.apiKey) {
      throw new Error('MTN disbursement credentials are not configured');
    }
    const basicAuth = Buffer.from(`${this.apiUser}:${this.apiKey}`).toString('base64');
    const response = await fetch(`${this.baseUrl}/disbursement/token/`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Authorization': `Basic ${basicAuth}`,
        'X-Target-Environment': this.targetEnvironment,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`MTN disbursement token failed: HTTP ${response.status} ${text}`);
    }
    const data = await response.json();
    this._disbToken = data.access_token;
    this._disbTokenExpiresAt = now + (data.expires_in || 3600) * 1000;
    return this._disbToken;
  }

  /**
   * Send money to a subscriber (payout / B2C transfer).
   * 202 Accepted = transfer queued, settles in a few seconds.
   */
  async disburse({ referenceId, amount, msisdn, externalId, payerMessage, payeeNote }) {
    const key = process.env.MTN_DISBURSEMENT_SUBSCRIPTION_KEY;
    if (!key) throw new Error('MTN_DISBURSEMENT_SUBSCRIPTION_KEY is not configured');
    if (!msisdn || !/^250\d{9}$/.test(msisdn)) throw new Error('Invalid payee msisdn');

    const token = await this.getDisbursementToken();
    const response = await fetch(`${this.baseUrl}/disbursement/v1_0/transfer`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'X-Reference-Id': referenceId,
        'X-Target-Environment': this.targetEnvironment,
        'Ocp-Apim-Subscription-Key': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: String(amount),
        currency: 'RWF',
        externalId: String(externalId || referenceId).slice(0, 20),
        payee: { partyIdType: 'MSISDN', partyId: String(msisdn) },
        payerMessage: String(payerMessage || 'Umunsi for Artists payout').replace(/[^\x20-\x7E]/g, '').slice(0, 100),
        payeeNote: String(payeeNote || 'Umunsi.com artist earnings').replace(/[^\x20-\x7E]/g, '').slice(0, 100),
      }),
      signal: AbortSignal.timeout(30000),
    });

    if (response.status === 202 || response.ok) {
      return { success: true, referenceId, status: 'PENDING' };
    }
    const text = await response.text().catch(() => '');
    throw new Error(`MTN disbursement failed: HTTP ${response.status} ${text}`);
  }

  /** Poll a payout transfer status. */
  async checkTransferStatus(referenceId) {
    const key = process.env.MTN_DISBURSEMENT_SUBSCRIPTION_KEY;
    const token = await this.getDisbursementToken();
    const response = await fetch(`${this.baseUrl}/disbursement/v1_0/transfer/${referenceId}`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'X-Target-Environment': this.targetEnvironment,
        'Ocp-Apim-Subscription-Key': key,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) {
      return { success: true, referenceId, status: 'PENDING', mtnStatus: 'PENDING' };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`MTN transfer status failed: HTTP ${response.status} ${text}`);
    }
    const data = await response.json();
    const mtnStatus = String(data.status || 'PENDING').toUpperCase();
    let status = 'PENDING';
    if (mtnStatus === 'SUCCESSFUL') status = 'SUCCESS';
    else if (['FAILED', 'TIMEOUT', 'REJECTED'].includes(mtnStatus)) status = 'FAILED';
    return {
      success: true,
      referenceId,
      status,
      mtnStatus,
      reason: data.reason || null,
      financialTransactionId: data.financialTransactionId || null,
    };
  }
}

module.exports = new MomoService();
