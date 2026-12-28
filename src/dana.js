'use strict';

const crypto = require('node:crypto');
const { assertValid, parseTlv } = require('./qris');

const HOSTS = {
  sandbox: 'https://api.sandbox.dana.id',
  production: 'https://api.saas.dana.id'
};
const GENERATE = '/v1.0/qr/qr-mpm-generate.htm';
const QUERY = '/rest/v1.1/debit/status';
const NOTIFY = '/v1.0/debit/notify';
const NOTIFY_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const CLOCK_TOLERANCE = 5 * 60 * 1000;
const WIB_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+07:00$/;

class DanaError extends Error {
  constructor(responseCode) {
    const safeCode = typeof responseCode === 'string' && /^\d{7}$/.test(responseCode) ? responseCode : null;
    super(safeCode ? `DANA returned response code ${safeCode}.` : 'The DANA response could not be validated.');
    this.status = 502;
    this.code = 'dana_error';
  }
}

function wibTimestamp(time) {
  return new Date(time + 7 * 60 * 60 * 1000).toISOString().slice(0, 19) + '+07:00';
}

function signatureInput(path, json, timestamp) {
  const hash = crypto.createHash('sha256').update(json).digest('hex');
  return Buffer.from(`POST:${path}:${hash}:${timestamp}`);
}

function isRef(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64;
}

function idrValue(value) {
  if (typeof value !== 'string' || !/^\d{1,16}(?:\.00?)?$/.test(value)) return NaN;
  const amount = Number(value);
  return Number.isSafeInteger(amount) ? amount : NaN;
}

function paymentEvidence(body, amount, time) {
  if (!isRef(body.originalPartnerReferenceNo) || !isRef(body.originalReferenceNo)) return null;
  if (amount?.currency !== 'IDR' || !Number.isSafeInteger(idrValue(amount.value))) return null;
  const paidAt = typeof time === 'string' && WIB_TIMESTAMP.test(time) ? Date.parse(time) : NaN;
  if (!Number.isFinite(paidAt)) return null;
  return { id: body.originalReferenceNo, amount: idrValue(amount.value), time: paidAt };
}

class Dana {
  constructor({ environment, merchantId, storeId, partnerId, channelId, privateKey, publicKey, origin,
    fetch: fetchImpl = globalThis.fetch, now = Date.now }) {
    if (!Object.hasOwn(HOSTS, environment)) throw new Error('DANA_ENV must be sandbox or production.');
    this.baseUrl = HOSTS[environment];
    this.merchantId = merchantId;
    this.storeId = storeId;
    this.partnerId = partnerId;
    this.channelId = channelId;
    this.privateKey = crypto.createPrivateKey(privateKey);
    this.publicKey = crypto.createPublicKey(publicKey);
    if (this.privateKey.asymmetricKeyType !== 'rsa' || this.publicKey.asymmetricKeyType !== 'rsa' ||
      this.privateKey.asymmetricKeyDetails.modulusLength < 2048 || this.publicKey.asymmetricKeyDetails.modulusLength < 2048) {
      throw new Error('DANA requires RSA keys of at least 2048 bits.');
    }
    this.origin = origin;
    this.fetch = fetchImpl;
    this.now = now;
  }

  async request(path, body, expectedCode) {
    const raw = JSON.stringify(body);
    const timestamp = wibTimestamp(this.now());
    const signature = crypto.sign('RSA-SHA256', signatureInput(path, raw, timestamp), this.privateKey).toString('base64');
    let response;
    let data;
    try {
      response = await this.fetch(this.baseUrl + path, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-timestamp': timestamp,
          'x-signature': signature,
          'x-partner-id': this.partnerId,
          'x-external-id': crypto.randomUUID(),
          'channel-id': this.channelId,
          ...(this.origin ? { origin: this.origin } : {})
        },
        body: raw,
        redirect: 'error',
        signal: AbortSignal.timeout(8000)
      });
      data = await response.json();
    } catch {
      throw new DanaError();
    }
    if (!response.ok || data?.responseCode !== expectedCode) throw new DanaError(data?.responseCode);
    return data;
  }

  async generate(invoice) {
    const data = await this.request(GENERATE, {
      merchantId: this.merchantId,
      storeId: this.storeId,
      partnerReferenceNo: invoice.id,
      amount: { value: invoice.amount.toFixed(2), currency: 'IDR' },
      validityPeriod: wibTimestamp(invoice.expires_at),
      additionalInfo: { terminalSource: 'MER', envInfo: { terminalType: 'SYSTEM', orderTerminalType: 'WEB' } }
    }, '2004700');
    if ((data.partnerReferenceNo != null && data.partnerReferenceNo !== invoice.id) ||
      (data.referenceNo != null && !isRef(data.referenceNo))) throw new DanaError();
    try {
      if (typeof data.qrContent !== 'string' || data.qrContent.length > 512) throw new Error();
      const qris = assertValid(data.qrContent);
      const fields = Object.fromEntries(parseTlv(qris));
      if (fields['01'] !== '12' || fields['53'] !== '360' || idrValue(fields['54']) !== invoice.amount) throw new Error();
      return { qris, reference: data.referenceNo ?? null };
    } catch {
      throw new DanaError();
    }
  }

  async query(invoice) {
    const data = await this.request(QUERY, {
      originalPartnerReferenceNo: invoice.id,
      serviceCode: '47',
      merchantId: this.merchantId
    }, '2005500');
    if (data.originalPartnerReferenceNo !== invoice.id) throw new DanaError();
    if (data.latestTransactionStatus !== '00') return null;
    const evidence = paymentEvidence(data, data.transAmount, data.paidTime);
    if (!evidence) throw new DanaError();
    return evidence;
  }

  verifyNotification(body, headers) {
    const timestamp = headers['x-timestamp'];
    const signature = headers['x-signature'];
    const now = this.now();
    const time = typeof timestamp === 'string' && WIB_TIMESTAMP.test(timestamp) ? Date.parse(timestamp) : NaN;
    if (!Number.isFinite(time) || time > now + CLOCK_TOLERANCE || time < now - NOTIFY_MAX_AGE - CLOCK_TOLERANCE ||
      typeof signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature) || headers['x-partner-id'] !== this.partnerId) {
      return false;
    }
    try {
      return crypto.verify('RSA-SHA256', signatureInput(NOTIFY, JSON.stringify(body), timestamp),
        this.publicKey, Buffer.from(signature, 'base64'));
    } catch {
      return false;
    }
  }

  notification(body) {
    if (body?.merchantId !== this.merchantId ||
      (body.externalStoreId != null && body.externalStoreId !== this.storeId) ||
      !isRef(body.originalPartnerReferenceNo) || !isRef(body.originalReferenceNo) ||
      typeof body.latestTransactionStatus !== 'string' || !/^\d{2}$/.test(body.latestTransactionStatus)) {
      throw Object.assign(new Error('Invalid DANA notification.'), { status: 400 });
    }
    if (body.latestTransactionStatus !== '00') return null;
    const evidence = paymentEvidence(body, body.amount, body.finishedTime);
    if (!evidence) throw Object.assign(new Error('Invalid DANA payment evidence.'), { status: 400 });
    return evidence;
  }
}

module.exports = { Dana, DanaError, NOTIFY, wibTimestamp };
