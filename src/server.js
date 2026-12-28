'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { toDynamic, parseTlv } = require('./qris');
const { GobizError, normalizePhone } = require('./gobiz');
const { NOTIFY, wibTimestamp } = require('./dana');

const MIN_AMOUNT = 1000;
const MAX_AMOUNT = 10000000;
const LOGIN_TTL_MS = 10 * 60 * 1000;
const OTP_LIMIT = 3; // OTP requests per LOGIN_TTL_MS window
const VERIFY_LIMIT = 5; // wrong OTP tries per login_id
const AUTH_IP_LIMIT = 30; // /v1/auth/* requests per IP per LOGIN_TTL_MS window
const BODY_LIMIT = 16 * 1024;
// DNS-rebinding guard: a browser tricked into calling the local port still sends the attacker's Host.
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Host header without the port, lowercased; '' when missing. */
function hostName(header) {
  const h = String(header || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.replace(/:\d+$/, '');
}

/** Pay page token: first 16 hex of HMAC-SHA256(API_KEY, id). A pay page can recompute it to check the link. */
function payToken(apiKey, id) {
  return crypto.createHmac('sha256', apiKey).update(String(id)).digest('hex').slice(0, 16);
}

function payUrl(template, apiKey, id) {
  if (!template) return null;
  const url = template.replaceAll('{id}', encodeURIComponent(id));
  return `${url}${url.includes('?') ? '&' : '?'}t=${payToken(apiKey, id)}`;
}

function merchantName(staticQris) {
  try { return parseTlv(String(staticQris || '').trim()).find(([tag]) => tag === '59')?.[1] || null; } catch { return null; }
}

function view(inv, { payUrlTemplate = '', apiKey = '', merchant = null } = {}) {
  return {
    id: inv.id,
    provider: inv.provider ?? 'gobiz',
    reference: inv.reference,
    description: inv.description,
    status: inv.status,
    base_amount: inv.base_amount,
    unique_code: inv.unique_code,
    amount: inv.amount,
    qris: inv.qris || null,
    pay_url: inv.qris ? payUrl(payUrlTemplate, apiKey, inv.id) : null,
    merchant_name: inv.provider === 'dana' ? merchantName(inv.qris) : merchant,
    created_at: new Date(inv.created_at).toISOString(),
    expires_at: new Date(inv.expires_at).toISOString(),
    paid_at: inv.paid_at ? new Date(inv.paid_at).toISOString() : null,
    late: Boolean(inv.late)
  };
}

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

const httpError = (status, code, message) => Object.assign(new Error(message), { status, code });

function readJson(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(httpError(413, 'validation_error', 'Body too large.')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(httpError(400, 'validation_error', 'Invalid JSON.')); }
    });
    req.on('error', reject);
  });
}

const CODE_BY_STATUS = { 400: 'validation_error', 401: 'unauthorized', 404: 'not_found', 409: 'conflict', 413: 'validation_error', 422: 'validation_error' };

function createServer({ store, gobiz, dana = null, defaultProvider = 'gobiz', poller, apiKey,
  staticQris, payUrlTemplate = '', version = null, now = Date.now }) {
  const viewOpts = { payUrlTemplate, apiKey, merchant: merchantName(staticQris) };
  const generating = new Map();
  const logins = new Map(); // login_id -> { otpToken, expiresAt, tries }; memory only, never written to disk
  let otpRequests = [];
  const authHits = new Map(); // ip -> request times in the last LOGIN_TTL_MS

  function authLimited(req) {
    const t = now();
    if (authHits.size > 1000) for (const [k, v] of authHits) if (!v.some((at) => at > t - LOGIN_TTL_MS)) authHits.delete(k);
    const ip = String(req.socket?.remoteAddress || '');
    const hits = (authHits.get(ip) || []).filter((at) => at > t - LOGIN_TTL_MS);
    hits.push(t);
    authHits.set(ip, hits);
    return hits.length > AUTH_IP_LIMIT;
  }

  async function auth(req, res, action, send) {
    const t = now();
    for (const [id, l] of logins) if (l.expiresAt <= t) logins.delete(id);

    if (action === 'otp') {
      const body = await readJson(req);
      const phone = normalizePhone(body.phone);
      if (!/^8\d{7,12}$/.test(phone)) throw httpError(422, 'validation_error', 'Invalid phone number. Example: 08123456789.');
      otpRequests = otpRequests.filter((at) => at > t - LOGIN_TTL_MS);
      if (otpRequests.length >= OTP_LIMIT) throw httpError(429, 'rate_limited', 'Too many OTP requests. Try again in 10 minutes.');
      otpRequests.push(t);
      const otpToken = await gobiz.requestOtp(phone);
      const loginId = crypto.randomBytes(16).toString('hex');
      const expiresAt = t + LOGIN_TTL_MS;
      logins.set(loginId, { otpToken, expiresAt, tries: 0 });
      return send(200, { login_id: loginId, expires_at: new Date(expiresAt).toISOString() });
    }

    if (action === 'verify') {
      const body = await readJson(req);
      const login = logins.get(String(body.login_id || ''));
      if (!login) throw httpError(404, 'not_found', 'Login session not found or expired. Request a new OTP.');
      const otp = String(body.otp || '').trim();
      if (!/^\d{4,8}$/.test(otp)) throw httpError(422, 'validation_error', 'OTP must be 4 to 8 digits.');
      if (++login.tries > VERIFY_LIMIT) {
        logins.delete(String(body.login_id));
        throw httpError(429, 'rate_limited', 'Too many wrong OTPs. Request a new OTP.');
      }
      // verifyOtp saves the session on this same Gobiz instance, so the running poller uses it at once.
      const session = await gobiz.verifyOtp(otp, login.otpToken);
      logins.delete(String(body.login_id));
      return send(200, { ok: true, merchant_id: session.merchant_id });
    }

    if (action === 'logout') {
      logins.clear();
      gobiz.logout();
      return send(200, { ok: true });
    }
    throw httpError(404, 'not_found', 'Not found.');
  }

  async function prepareDana(invoice) {
    if (invoice.status !== 'creating') return invoice;
    if (invoice.expires_at <= now()) {
      store.expire(now());
      return store.get(invoice.id);
    }
    if (!generating.has(invoice.id)) {
      const pending = dana.generate(invoice)
        .then((qr) => store.saveDanaQr(invoice.id, qr))
        .finally(() => generating.delete(invoice.id));
      generating.set(invoice.id, pending);
    }
    return generating.get(invoice.id);
  }

  async function notify(req, send) {
    const response = (status, responseCode, responseMessage) =>
      send(status, { responseCode, responseMessage }, { 'x-timestamp': wibTimestamp(now()) });
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return response(400, '4005600', 'Invalid content type');
    }
    try {
      const body = await readJson(req);
      if (!dana.verifyNotification(body, req.headers)) return response(401, '4015600', 'Invalid signature');
      const evidence = dana.notification(body);
      const invoice = store.get(body.originalPartnerReferenceNo);
      if (!invoice || invoice.provider !== 'dana') return response(500, '5005601', 'Unknown invoice');
      if (evidence && !store.markDanaPaid(invoice.id, evidence)) return response(500, '5005601', 'Payment evidence does not match');
      return response(200, '2005600', 'Successful');
    } catch (error) {
      if (error.status === 400 || error.status === 413) return response(error.status, '4005600', 'Invalid notification');
      return response(500, '5005601', 'Notification not processed');
    }
  }

  return http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(body));
    };
    const fail = (status, code, message) => send(status, { error: { message, code } });
    try {
      if (!LOCAL_HOSTS.has(hostName(req.headers.host))) return fail(403, 'forbidden_host', 'Host not allowed.');
      if (Number(req.headers['content-length']) > BODY_LIMIT) return fail(413, 'validation_error', 'Body too large.');
      if (dana && req.method === 'POST' && req.url === NOTIFY) return await notify(req, send);

      const url = new URL(req.url, 'http://local');
      const parts = url.pathname.split('/').filter(Boolean); // ['v1','invoices',id,'cancel']
      const isHealth = req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'health' && parts.length === 2;
      if (parts[0] === 'v1' && parts[1] === 'auth' && authLimited(req)) return fail(429, 'rate_limited', 'Too many login attempts. Try again in 10 minutes.');

      const rawAuth = req.headers.authorization;
      // Liveness only without a key: no merchant, session or queue details leave the process.
      if (isHealth && !rawAuth) return send(200, { ok: true });
      const authHeader = String(rawAuth || '').replace(/^Bearer\s+/i, '');
      if (!authHeader || !sameSecret(authHeader, apiKey)) return fail(401, 'unauthorized', 'Invalid API key.');

      if (parts[0] !== 'v1') return fail(404, 'not_found', 'Not found.');

      if (isHealth) {
        const s = gobiz?.session;
        return send(200, {
          ok: true,
          gobiz: gobiz ? (gobiz.loggedIn ? 'ok' : 'login_required') : 'disabled',
          ...(dana ? { dana: 'configured', default_provider: defaultProvider } : {}),
          merchant_id: s?.merchant_id || null,
          session_updated_at: s?.updated_at || null,
          pending: store.pendingCount(),
          last_error: poller.lastError,
          last_poll_at: poller.lastPollAt ? new Date(poller.lastPollAt).toISOString() : null,
          version
        });
      }

      if (parts[1] === 'auth' && req.method === 'POST' && parts.length === 3) {
        if (!gobiz) return fail(503, 'provider_disabled', 'GoBiz is not configured.');
        return await auth(req, res, parts[2], send);
      }

      if (parts[1] !== 'invoices') return fail(404, 'not_found', 'Not found.');

      if (req.method === 'POST' && parts.length === 2) {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(422, 'validation_error', 'Expected an invoice object.');
        const baseAmount = Math.round(Number(body.amount));
        if (!Number.isSafeInteger(baseAmount) || baseAmount < MIN_AMOUNT || baseAmount > MAX_AMOUNT) {
          return fail(422, 'validation_error', `Amount must be between Rp${MIN_AMOUNT} and Rp${MAX_AMOUNT}.`);
        }
        if (body.callback_url && !/^https?:\/\//i.test(String(body.callback_url))) return fail(422, 'validation_error', 'callback_url must be http(s).');
        const provider = body.provider ?? defaultProvider;
        if (provider !== 'gobiz' && provider !== 'dana') return fail(422, 'validation_error', 'Provider must be gobiz or dana.');
        const minutes = Math.min(60, Math.max(5, Number(body.expires_in) || 15));
        const invoiceInput = {
          baseAmount,
          reference: body.reference ? String(body.reference).slice(0, 100) : null,
          description: body.description ? String(body.description).slice(0, 200) : null,
          callbackUrl: body.callback_url ? String(body.callback_url) : null,
          idempotencyKey: req.headers['idempotency-key'] ? String(req.headers['idempotency-key']).slice(0, 100) : null,
          expiresInMs: Math.round(minutes * 60 * 1000)
        };
        if (provider === 'dana') {
          if (!dana) return fail(503, 'provider_disabled', 'DANA is not configured.');
          if (!Number.isSafeInteger(Number(body.amount))) return fail(422, 'validation_error', 'DANA amount must be whole rupiah.');
          if (!invoiceInput.idempotencyKey || String(req.headers['idempotency-key']).length > 100 ||
            !/^[\x21-\x7e]+$/.test(invoiceInput.idempotencyKey)) {
            return fail(422, 'validation_error', 'DANA requires an Idempotency-Key of 1–100 printable characters without spaces.');
          }
          const inv = await prepareDana(store.reserveDana(invoiceInput));
          return send(201, view(inv, viewOpts));
        }
        if (!gobiz) return fail(503, 'provider_disabled', 'GoBiz is not configured.');
        if (!gobiz.loggedIn) return fail(503, 'gobiz_login_required', 'Gateway is not logged in to GoBiz, so bills cannot be checked. Log in with npm run login or POST /v1/auth/otp.');
        const inv = store.create({ ...invoiceInput, makeQris: (amount) => toDynamic(staticQris, amount) });
        return send(201, view(inv, viewOpts));
      }

      const inv = parts[2] && store.get(parts[2]);
      if (!inv) return fail(404, 'not_found', 'Bill not found.');

      if (req.method === 'GET' && parts.length === 3) return send(200, view(inv, viewOpts));

      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'refresh') {
        if (inv.provider !== 'dana') return fail(409, 'conflict', 'Only DANA invoices support a status refresh.');
        if (!dana) return fail(503, 'provider_disabled', 'DANA is not configured.');
        if (inv.status !== 'paid') {
          const evidence = await dana.query(inv);
          if (evidence && !store.markDanaPaid(inv.id, evidence)) {
            return fail(502, 'dana_payment_mismatch', 'DANA payment evidence does not match the invoice.');
          }
        }
        return send(200, view(store.get(inv.id), viewOpts));
      }

      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'cancel') {
        if (inv.provider === 'dana') return fail(409, 'dana_cancel_unsupported', 'Cancel DANA invoices through DANA or let the QR expire.');
        if (!store.cancel(inv.id)) return fail(409, 'conflict', `Bill is ${inv.status} and cannot be cancelled.`);
        return send(200, view(store.get(inv.id), viewOpts));
      }

      return fail(404, 'not_found', 'Not found.');
    } catch (err) {
      // GoBiz's own 401/400 must not look like a wrong API key to the caller.
      if (err instanceof GobizError) return fail(502, 'gobiz_error', err.message);
      if (err.status) return fail(err.status, err.code || CODE_BY_STATUS[err.status] || 'internal', err.message);
      return fail(500, 'internal', 'Internal error.');
    }
  });
}

module.exports = { createServer, view, payToken, payUrl, merchantName };
