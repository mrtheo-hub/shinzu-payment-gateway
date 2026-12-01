'use strict';

// Unofficial GoBiz (GoPay Merchant) client: the same calls the GoBiz web dashboard makes.
// Wire details cross-checked against ItsAzni/gobiz-pay, alhifnywahid/merchantid, AlfinAI/QrisMerchantID
// and kavionn/gobiz-payment (2026-11). Not a documented API: it can change or block the account without notice.

const fs = require('node:fs');
const crypto = require('node:crypto');

const API_URL = 'https://api.gobiz.co.id';
// portal.gofoodmerchant.co.id answers "no Route matched" for /goid/* (tried 2026-11-22); auth stays on the API host.
const GOID_URL = API_URL;
const PORTAL_ORIGIN = 'https://portal.gofoodmerchant.co.id';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const TX_URL = 'https://api.gojekapi.com/merchant-analytics/v2/merchants/transactions';
const CLIENT_ID = 'go-biz-web-new';
const TIMEOUT_MS = 15000;

class GobizError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.replace(/^62/, '').replace(/^0/, '');
}

class Gobiz {
  /**
   * @param {object} o
   * @param {string} o.sessionFile  where tokens are kept (holds live bearer tokens: keep it out of git and backups)
   * @param {Function} [o.fetch]    injectable for tests
   */
  constructor({ sessionFile, fetch: fetchImpl = globalThis.fetch, appVersion, amountDivisor = 100, log = () => {} }) {
    this.sessionFile = sessionFile;
    this.fetch = fetchImpl;
    this.appVersion = appVersion || 'platform-v3.125.0-e1923971';
    this.amountDivisor = amountDivisor;
    this.log = log;
    this.session = this.#load();
    this.refreshing = null;
  }

  #load() {
    try { return JSON.parse(fs.readFileSync(this.sessionFile, 'utf8')); } catch { return null; }
  }

  #save(session) {
    this.session = session;
    // Atomic: a crash mid-write never leaves a torn token file. The temp file is new, so mode 0o600 applies.
    const tmp = `${this.sessionFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.sessionFile);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    try { fs.chmodSync(this.sessionFile, 0o600); } catch {}
  }

  get loggedIn() { return Boolean(this.session?.access_token && this.session?.merchant_id && !this.session?.dead); }

  /** Data calls get the slim portal set; /goid/* auth calls also need the device headers or GoBiz answers "required parameter missing". */
  #headers(token, authCall) {
    const headers = {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      'authentication-type': 'go-id',
      authorization: token ? `Bearer ${token}` : 'Bearer',
      'content-type': 'application/json',
      origin: PORTAL_ORIGIN,
      referer: PORTAL_ORIGIN + '/',
      'user-agent': USER_AGENT
    };
    if (!authCall) return headers;
    return {
      ...headers,
      'accept-language': 'id',
      'gojek-country-code': 'ID',
      'gojek-timezone': 'Asia/Jakarta',
      'x-appversion': this.appVersion,
      'x-phonemake': 'Windows 10 64-bit',
      'x-phonemodel': 'Chrome 148.0.0.0 on Windows 10 64-bit',
      'x-platform': 'Web',
      'x-user-locale': 'en-US',
      'x-user-type': 'merchant',
      'x-deviceos': 'Web',
      'x-appid': 'go-biz-web-dashboard',
      'x-uniqueid': this.session?.unique_id || (this.pendingUniqueId ||= crypto.randomUUID())
    };
  }

  async #call(method, url, { token, body } = {}) {
    const res = await this.fetch(url, {
      method,
      headers: this.#headers(token, url.startsWith(GOID_URL + '/goid/')),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.errors?.[0]?.message || data?.message || data?.error || `HTTP ${res.status}`;
      throw new GobizError(`GoBiz: ${msg}`, res.status, data);
    }
    return data;
  }

  // ---------- login (run once from scripts/login.js) ----------

  async requestOtp(phone) {
    const data = await this.#call('POST', `${GOID_URL}/goid/login/request`, {
      body: { client_id: CLIENT_ID, phone_number: normalizePhone(phone), country_code: '62' }
    });
    const otpToken = data?.data?.otp_token;
    if (!otpToken) throw new GobizError('GoBiz did not return an otp_token.', 200, data);
    return otpToken;
  }

  async verifyOtp(otp, otpToken) {
    const tokens = await this.#call('POST', `${GOID_URL}/goid/token`, {
      body: { client_id: CLIENT_ID, grant_type: 'otp', data: { otp: String(otp).trim(), otp_token: otpToken } }
    });
    return this.#adopt(tokens);
  }

  /** Forget the tokens here and on disk; the next bill needs a fresh OTP login. */
  logout() {
    this.session = null;
    fs.rmSync(this.sessionFile, { force: true });
  }

  async #adopt(tokens) {
    if (!tokens?.access_token) throw new GobizError('GoBiz did not return an access_token.', 200, tokens);
    const me = await this.#call('GET', `${API_URL}/v1/users/me`, { token: tokens.access_token });
    const merchantId = me?.user?.merchant_id;
    if (!merchantId) throw new GobizError('This account has no merchant_id (not a GoBiz merchant account?).', 200, me);
    this.#save({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || this.session?.refresh_token || null,
      // expires_in is not always sent; without it the token is refreshed on the first 401.
      expires_at: tokens.expires_in ? Date.now() + Number(tokens.expires_in) * 1000 : null,
      merchant_id: merchantId,
      unique_id: this.session?.unique_id || this.pendingUniqueId || crypto.randomUUID(),
      updated_at: new Date().toISOString()
    });
    return this.session;
  }

  // ---------- token upkeep ----------

  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      if (!this.session?.refresh_token) throw new GobizError('No refresh_token. Log in again.', 401);
      try {
        // Refresh token must sit inside `data`; a top-level refresh_token gets 401 goid:error:unauthorized.
        const tokens = await this.#call('POST', `${GOID_URL}/goid/token`, {
          body: { client_id: CLIENT_ID, grant_type: 'refresh_token', data: { refresh_token: this.session.refresh_token } }
        });
        await this.#adopt(tokens);
        this.log('session refreshed');
      } catch (err) {
        if (err.status === 400 || err.status === 401) this.#save({ ...this.session, dead: true });
        throw err;
      }
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async #authed(method, url) {
    if (!this.loggedIn) throw new GobizError('Not logged in to GoBiz. Run: npm run login', 401);
    if (this.session.expires_at && Date.now() > this.session.expires_at - 5 * 60 * 1000) await this.refresh();
    try {
      return await this.#call(method, url, { token: this.session.access_token });
    } catch (err) {
      if (err.status !== 401) throw err;
      await this.refresh();
      return this.#call(method, url, { token: this.session.access_token });
    }
  }

  /**
   * Settled QRIS/GoPay payments between two times, newest first.
   * @returns {Promise<Array<{id:string, amount:number, time:number, status:string, paymentType:string}>>}
   */
  async transactions(fromMs, toMs, { pageSize = 100, maxPages = 5 } = {}) {
    const out = [];
    for (let page = 0; page < maxPages; page++) {
      const q = new URLSearchParams({
        from: String(page * pageSize),
        size: String(pageSize),
        statuses: 'SETTLEMENT,CAPTURE',
        payment_types: 'QRIS,GOPAY',
        start_time: new Date(fromMs).toISOString(),
        end_time: new Date(toMs).toISOString(),
        merchant_ids: this.session?.merchant_id || ''
      });
      const data = await this.#authed('GET', `${TX_URL}?${q}`);
      const list = Array.isArray(data?.transactions) ? data.transactions : [];
      for (const tx of list) {
        out.push({
          id: String(tx.id || tx.order_id),
          // gross_amount comes in minor units (sen); GOBIZ_AMOUNT_DIVISOR=1 if a feed ever sends rupiah.
          amount: Math.round(Number(tx.gross_amount) / this.amountDivisor),
          time: Date.parse(tx.transaction_time || tx.settlement_time),
          status: String(tx.transaction_status || '').toLowerCase(),
          paymentType: String(tx.payment_type || '').toLowerCase()
        });
      }
      if (list.length < pageSize) break;
    }
    return out;
  }
}

module.exports = { Gobiz, GobizError, normalizePhone };
