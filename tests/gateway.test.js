'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { crc16, parseTlv, toDynamic, assertValid } = require('../src/qris');
const { openStore } = require('../src/store');
const { match, signedEvent, createPoller } = require('../src/poller');
const { Gobiz, normalizePhone } = require('../src/gobiz');
const { payToken, payUrl } = require('../src/server');
const { parseHeaders } = require('../src/config');

// Synthetic static QRIS (not a real merchant).
const body = '000201010211' + '26290015ID.CO.GOJEK.WWW0106TESTID' + '52045812530336058' + '02ID5909TOKO TEST6007JAKARTA6105123456304';
const STATIC = body + crc16(body);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'spg-test-'));

test('crc16 matches CCITT-FALSE check value', () => {
  assert.equal(crc16('123456789'), '29B1');
});

test('static QRIS becomes dynamic with amount and valid CRC', () => {
  const dyn = toDynamic(STATIC, 50123);
  assertValid(dyn);
  const tags = Object.fromEntries(parseTlv(dyn));
  assert.equal(tags['01'], '12');
  assert.equal(tags['54'], '50123');
  assert.equal(tags['59'], 'TOKO TEST');
  const order = parseTlv(dyn).map(([t]) => t);
  assert.ok(order.indexOf('54') < order.indexOf('58') && order.indexOf('54') > order.indexOf('53'));
  const badCrc = STATIC.slice(0, -1) + (STATIC.endsWith('0') ? '1' : '0');
  assert.throws(() => toDynamic(badCrc, 1000), /CRC/);
});

test('unique amounts never collide while reserved', () => {
  const store = openStore(path.join(tmp(), 'db.sqlite'), { graceMs: 60000, uniqueMax: 50 });
  const amounts = new Set();
  for (let i = 0; i < 50; i++) {
    const inv = store.create({ baseAmount: 10000, expiresInMs: 60000, makeQris: (a) => toDynamic(STATIC, a) });
    assert.ok(inv.unique_code >= 1 && inv.unique_code <= 50);
    amounts.add(inv.amount);
  }
  assert.equal(amounts.size, 50);
  assert.throws(() => store.create({ baseAmount: 10000, expiresInMs: 60000, makeQris: (a) => toDynamic(STATIC, a) }), /unique codes/);
  store.close();
});

test('idempotency key returns the same bill', () => {
  const store = openStore(path.join(tmp(), 'db.sqlite'), { graceMs: 0, uniqueMax: 499 });
  const a = store.create({ baseAmount: 20000, idempotencyKey: 'order-1', expiresInMs: 60000, makeQris: (x) => String(x) });
  const b = store.create({ baseAmount: 20000, idempotencyKey: 'order-1', expiresInMs: 60000, makeQris: (x) => String(x) });
  assert.equal(a.id, b.id);
  store.close();
});

test('match: amount + window, unpaid statuses and stale payments ignored', () => {
  const now = Date.now();
  const inv = [{ id: 'A', amount: 10123, created_at: now - 60000, expires_at: now + 600000 }];
  assert.equal(match(inv, [{ id: 't1', amount: 10123, time: now, status: 'pending' }], 0).length, 0);
  assert.equal(match(inv, [{ id: 't2', amount: 10123, time: now - 3600000, status: 'settlement' }], 0).length, 0);
  assert.equal(match(inv, [{ id: 't3', amount: 10124, time: now, status: 'settlement' }], 0).length, 0);
  const pairs = match(inv, [{ id: 't4', amount: 10123, time: now, status: 'settlement' }, { id: 't5', amount: 10123, time: now, status: 'capture' }], 0);
  assert.deepEqual(pairs.map(([i, t]) => [i.id, t.id]), [['A', 't4']]);
});

test('one transaction pays one bill only, survives reopen', () => {
  const file = path.join(tmp(), 'db.sqlite');
  let store = openStore(file, { graceMs: 0, uniqueMax: 499 });
  const a = store.create({ baseAmount: 5000, expiresInMs: 60000, makeQris: String });
  const b = store.create({ baseAmount: 7000, expiresInMs: 60000, makeQris: String });
  assert.equal(store.markPaid(a.id, { id: 'tx-1', time: Date.now() }), true);
  store.close();
  store = openStore(file, { graceMs: 0, uniqueMax: 499 });
  assert.equal(store.markPaid(b.id, { id: 'tx-1', time: Date.now() }), false);
  assert.equal(store.markPaid(a.id, { id: 'tx-2', time: Date.now() }), false);
  assert.equal(store.get(a.id).status, 'paid');
  store.close();
});

test('webhook signature is HMAC of "<ts>.<raw>"', () => {
  const { raw, headers } = signedEvent({ id: 'SPG-X', reference: 'r', amount: 1, base_amount: 1, unique_code: 0, paid_at: 0, late: 0 }, 'secret', 1700000000000);
  const expected = crypto.createHmac('sha256', 'secret').update(`1700000000.${raw}`).digest('hex');
  assert.equal(headers['x-signature'], expected);
  assert.equal(JSON.parse(raw).event, 'payment.paid');
});

test('HTTP API: auth, validation, create, read, cancel', async () => {
  const { createServer } = require('../src/server');
  const store = openStore(path.join(tmp(), 'db.sqlite'), { graceMs: 0, uniqueMax: 499 });
  const gobiz = { loggedIn: true };
  const server = createServer({ store, gobiz, poller: { lastError: null, lastPollAt: null }, apiKey: 'k'.repeat(30), staticQris: STATIC, payUrlTemplate: 'https://pay.test/pay/{id}', version: '8.8.0' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { authorization: 'Bearer ' + 'k'.repeat(30), 'content-type': 'application/json' };
  const call = async (method, p, body, headers = H) => {
    const res = await fetch(base + p, { method, headers, body: body && JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  try {
    assert.deepEqual(await call('GET', '/v1/health', null, {}), [200, { ok: true }], 'no key: liveness only');
    assert.deepEqual(await call('GET', '/v1/health', null, { authorization: 'Bearer wrong' }), [401, { error: { message: 'Invalid API key.', code: 'unauthorized' } }]);
    assert.equal((await call('GET', '/v1/invoices/SPG-NOPE', null, {}))[0], 401, 'every other route needs the key');
    assert.deepEqual((await call('GET', '/v1/health'))[1].gobiz, 'ok');
    const [vs, ve] = await call('POST', '/v1/invoices', { amount: 5 });
    assert.equal(vs, 422);
    assert.equal(ve.error.code, 'validation_error');
    assert.equal(typeof ve.error.message, 'string');
    const [s, inv] = await call('POST', '/v1/invoices', { amount: 50000, reference: 'ORD-1' });
    assert.equal(s, 201);
    assert.equal(inv.amount, 50000 + inv.unique_code);
    assert.match(inv.id, /^SPG-[0-9A-F]{16}$/);
    assert.equal(inv.merchant_name, 'TOKO TEST');
    const token = crypto.createHmac('sha256', 'k'.repeat(30)).update(inv.id).digest('hex').slice(0, 16);
    assert.equal(inv.pay_url, `https://pay.test/pay/${inv.id}?t=${token}`);
    assert.equal(payToken('k'.repeat(30), inv.id), token);
    assert.equal(Object.fromEntries(parseTlv(inv.qris))['54'], String(inv.amount));
    assert.equal((await call('GET', `/v1/invoices/${inv.id}`))[1].status, 'pending');
    assert.equal((await call('POST', `/v1/invoices/${inv.id}/cancel`))[1].status, 'cancelled');
    assert.equal((await call('POST', `/v1/invoices/${inv.id}/cancel`))[1].error.code, 'conflict');
    assert.equal((await call('GET', '/v1/invoices/SPG-NOPE'))[1].error.code, 'not_found');
    gobiz.loggedIn = false;
    const [ls, le] = await call('POST', '/v1/invoices', { amount: 50000 });
    assert.equal(ls, 503);
    assert.equal(le.error.code, 'gobiz_login_required');
  } finally {
    server.close();
    store.close();
  }
});

test('phone normalization', () => {
  assert.equal(normalizePhone('0812-3456-789'), '8123456789');
  assert.equal(normalizePhone('+62 812 3456 789'), '8123456789');
});

test('end to end with fake GoBiz: login, refresh on 401, settle, webhook', async () => {
  const dir = tmp();
  const calls = [];
  let txCalls = 0;
  const hooks = [];
  const fakeFetch = async (url, init = {}) => {
    const u = new URL(url);
    const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
    calls.push(`${init.method || 'GET'} ${u.pathname}`);
    if (u.pathname === '/goid/login/request') return json(200, { data: { otp_token: 'otp-tok' } });
    if (u.pathname === '/goid/token') {
      const b = JSON.parse(init.body);
      if (b.grant_type === 'otp') { assert.deepEqual(b.data, { otp: '1234', otp_token: 'otp-tok' }); return json(200, { access_token: 'A1', refresh_token: 'R1' }); }
      if (b.grant_type === 'refresh_token') { assert.equal(b.data.refresh_token, 'R1'); return json(200, { access_token: 'A2', refresh_token: 'R2' }); }
    }
    if (u.pathname === '/v1/users/me') return json(200, { user: { merchant_id: 'M-1' } });
    if (u.hostname === 'api.gojekapi.com') {
      txCalls++;
      if (init.headers.authorization === 'Bearer A1') return json(401, { message: 'expired' });
      assert.equal(u.searchParams.get('merchant_ids'), 'M-1');
      return json(200, { transactions: [{ id: 'gtx-9', gross_amount: pending.amount * 100, transaction_status: 'SETTLEMENT', payment_type: 'QRIS', transaction_time: new Date().toISOString() }] });
    }
    if (u.hostname === 'merchant.example') { hooks.push(init); return json(200, {}); }
    throw new Error('unexpected ' + url);
  };
  const gobiz = new Gobiz({ sessionFile: path.join(dir, 's.json'), fetch: fakeFetch });
  await gobiz.verifyOtp('1234', await gobiz.requestOtp('0812')); // login
  assert.equal(gobiz.loggedIn, true);

  const store = openStore(path.join(dir, 'db.sqlite'), { graceMs: 0, uniqueMax: 499 });
  var pending = store.create({ baseAmount: 25000, callbackUrl: 'http://merchant.example/hook', expiresInMs: 600000, makeQris: (a) => toDynamic(STATIC, a) });
  const poller = createPoller({ store, gobiz, graceMs: 0, intervalMs: 5000, webhookSecret: 'whsec', callbackHeaders: { 'x-proxy-secret': 'proxy-1', 'x-signature': 'evil' }, fetch: fakeFetch });
  await poller.tick();

  assert.equal(store.get(pending.id).status, 'paid');
  assert.equal(store.get(pending.id).tx_id, 'gtx-9');
  assert.equal(txCalls, 2, 'first call 401, refreshed, retried');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 's.json'), 'utf8')).access_token, 'A2');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'session written atomically, no temp file left');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 's.json')).mode & 0o777, 0o600);
  assert.equal(hooks.length, 1);
  assert.equal(JSON.parse(hooks[0].body).data.id, pending.id);
  assert.equal(hooks[0].headers['x-proxy-secret'], 'proxy-1');
  const ts = hooks[0].headers['x-timestamp'];
  assert.equal(hooks[0].headers['x-signature'], crypto.createHmac('sha256', 'whsec').update(`${ts}.${hooks[0].body}`).digest('hex'), 'extra headers never override the signature');
  assert.equal(poller.lastPollAt > 0, true);
  await poller.tick();
  assert.equal(hooks.length, 1, 'webhook sent once');
  store.close();
});

test('CALLBACK_HEADERS_JSON parsing and pay_url template', () => {
  assert.deepEqual(parseHeaders(''), {});
  assert.deepEqual(parseHeaders('{"X-Proxy-Secret":"abc"}'), { 'x-proxy-secret': 'abc' });
  assert.throws(() => parseHeaders('[1]'), /CALLBACK_HEADERS_JSON/);
  assert.throws(() => parseHeaders('{"a":1}'), /CALLBACK_HEADERS_JSON/);
  assert.throws(() => parseHeaders('nope'), /CALLBACK_HEADERS_JSON/);
  assert.equal(payUrl('', 'k', 'SPG-1'), null);
  assert.equal(payUrl('https://x.test/p?x=1&id={id}', 'k', 'SPG-1'), `https://x.test/p?x=1&id=SPG-1&t=${payToken('k', 'SPG-1')}`);
  assert.match(payToken('k', 'SPG-1'), /^[0-9a-f]{16}$/);
});

test('HTTP login: otp, verify adopts session without restart, rate limit, logout', async () => {
  const { createServer } = require('../src/server');
  const dir = tmp();
  const sessionFile = path.join(dir, 's.json');
  let otpCalls = 0;
  const fakeFetch = async (url, init = {}) => {
    const u = new URL(url);
    const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (u.pathname === '/goid/login/request') {
      otpCalls++;
      assert.equal(JSON.parse(init.body).phone_number, '81234567890');
      return json(200, { data: { otp_token: 'otp-tok-' + otpCalls } });
    }
    if (u.pathname === '/goid/token') {
      const b = JSON.parse(init.body);
      if (b.data.otp !== '123456') return json(401, { errors: [{ message: 'wrong OTP' }] });
      assert.equal(b.data.otp_token, 'otp-tok-1');
      return json(200, { access_token: 'A1', refresh_token: 'R1' });
    }
    if (u.pathname === '/v1/users/me') return json(200, { user: { merchant_id: 'G-77' } });
    throw new Error('unexpected ' + url);
  };
  const gobiz = new Gobiz({ sessionFile, fetch: fakeFetch });
  const store = openStore(path.join(dir, 'db.sqlite'), { graceMs: 0, uniqueMax: 499 });
  let clock = 1_800_000_000_000;
  const server = createServer({ store, gobiz, poller: { lastError: null, lastPollAt: null }, apiKey: 'k'.repeat(30), staticQris: STATIC, version: '8.8.0', now: () => clock });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { authorization: 'Bearer ' + 'k'.repeat(30), 'content-type': 'application/json' };
  const call = async (method, p, body, headers = H) => {
    const res = await fetch(base + p, { method, headers, body: body && JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  try {
    assert.equal((await call('POST', '/v1/auth/otp', { phone: '081234567890' }, {}))[1].error.code, 'unauthorized');
    let [s, b] = await call('GET', '/v1/health');
    assert.deepEqual(b, { ok: true, gobiz: 'login_required', merchant_id: null, session_updated_at: null, pending: 0, last_error: null, last_poll_at: null, version: '8.8.0' });
    assert.equal((await call('POST', '/v1/auth/otp', { phone: '12' }))[1].error.code, 'validation_error');

    [s, b] = await call('POST', '/v1/auth/otp', { phone: '081234567890' });
    assert.equal(s, 200);
    assert.match(b.login_id, /^[0-9a-f]{32}$/);
    assert.equal(b.expires_at, new Date(clock + 600000).toISOString());
    const loginId = b.login_id;
    assert.equal(JSON.stringify(b).includes('otp-tok'), false, 'otp_token stays server-side');

    assert.equal((await call('POST', '/v1/auth/verify', { login_id: 'nope', otp: '123456' }))[1].error.code, 'not_found');
    assert.equal((await call('POST', '/v1/auth/verify', { login_id: loginId, otp: 'ab' }))[1].error.code, 'validation_error');
    [s, b] = await call('POST', '/v1/auth/verify', { login_id: loginId, otp: '000000' });
    assert.deepEqual([s, b.error.code], [502, 'gobiz_error'], 'GoBiz 401 is not reported as a wrong API key');
    [s, b] = await call('POST', '/v1/auth/verify', { login_id: loginId, otp: '123456' });
    assert.deepEqual([s, b], [200, { ok: true, merchant_id: 'G-77' }]);
    assert.equal(gobiz.loggedIn, true, 'running instance adopted the session');
    [s, b] = await call('GET', '/v1/health');
    assert.equal(b.gobiz, 'ok');
    assert.equal(b.merchant_id, 'G-77');
    assert.ok(b.session_updated_at);
    assert.equal((await call('POST', '/v1/auth/verify', { login_id: loginId, otp: '123456' }))[0], 404, 'login_id is single use');

    await call('POST', '/v1/auth/otp', { phone: '081234567890' });
    await call('POST', '/v1/auth/otp', { phone: '081234567890' });
    [s, b] = await call('POST', '/v1/auth/otp', { phone: '081234567890' });
    assert.deepEqual([s, b.error.code], [429, 'rate_limited']);
    clock += 600001;
    assert.equal((await call('POST', '/v1/auth/otp', { phone: '081234567890' }))[0], 200, 'window resets after 10 min');

    [s, b] = await call('POST', '/v1/auth/otp', { phone: '081234567890' });
    const expiring = b.login_id;
    clock += 600001;
    assert.equal((await call('POST', '/v1/auth/verify', { login_id: expiring, otp: '123456' }))[0], 404, 'expired after 10 min');

    assert.deepEqual(await call('POST', '/v1/auth/logout'), [200, { ok: true }]);
    assert.equal(gobiz.loggedIn, false);
    assert.equal(fs.existsSync(sessionFile), false);
    assert.equal((await call('GET', '/v1/health'))[1].gobiz, 'login_required');
  } finally {
    server.close();
    store.close();
  }
});

test('verify gives up after 5 wrong OTPs', async () => {
  const { createServer } = require('../src/server');
  const dir = tmp();
  const gobiz = { loggedIn: false, session: null, requestOtp: async () => 'tok', verifyOtp: async () => { throw new (require('../src/gobiz').GobizError)('GoBiz: wrong OTP', 401); } };
  const store = openStore(path.join(dir, 'db.sqlite'), { graceMs: 0, uniqueMax: 499 });
  const server = createServer({ store, gobiz, poller: { lastError: null, lastPollAt: null }, apiKey: 'k'.repeat(30), staticQris: STATIC });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { authorization: 'Bearer ' + 'k'.repeat(30), 'content-type': 'application/json' };
  const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  try {
    const [, { login_id }] = await post('/v1/auth/otp', { phone: '+62 812 3456 7890' });
    for (let i = 0; i < 5; i++) assert.equal((await post('/v1/auth/verify', { login_id, otp: '1111' }))[0], 502);
    assert.equal((await post('/v1/auth/verify', { login_id, otp: '1111' }))[1].error.code, 'rate_limited');
    assert.equal((await post('/v1/auth/verify', { login_id, otp: '1111' }))[0], 404);
  } finally {
    server.close();
    store.close();
  }
});

test('HTTP hardening: Host guard, body cap, per-IP auth rate limit', async () => {
  const http = require('node:http');
  const { createServer } = require('../src/server');
  const dir = tmp();
  const gobiz = { loggedIn: false, session: null, requestOtp: async () => 'tok', verifyOtp: async () => { throw new Error('no'); }, logout: () => {} };
  const store = openStore(path.join(dir, 'db.sqlite'), { graceMs: 0, uniqueMax: 499 });
  const server = createServer({ store, gobiz, poller: { lastError: null, lastPollAt: null }, apiKey: 'k'.repeat(30), staticQris: STATIC });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const raw = (method, p, { host = `127.0.0.1:${port}`, body = '', auth = true } = {}) => new Promise((resolve, reject) => {
    const headers = { host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
    if (auth) headers.authorization = 'Bearer ' + 'k'.repeat(30);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve([res.statusCode, data ? JSON.parse(data) : null]));
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    assert.equal((await raw('GET', '/v1/health', { host: 'evil.example:8787' }))[0], 403, 'DNS rebinding: foreign Host refused even with the key');
    assert.equal((await raw('GET', '/v1/health', { host: 'evil.example', auth: false }))[1].error.code, 'forbidden_host');
    assert.equal((await raw('GET', '/v1/health', { host: `localhost:${port}` }))[0], 200);
    assert.equal((await raw('GET', '/v1/health', { host: `[::1]:${port}` }))[0], 200);

    const [bs, bb] = await raw('POST', '/v1/invoices', { body: JSON.stringify({ amount: 5000, description: 'x'.repeat(17 * 1024) }) });
    assert.deepEqual([bs, bb.error.code], [413, 'validation_error'], 'body over 16 KB refused');

    // 30 auth requests per IP per 10 min, counted before the key check so guessing is throttled too.
    for (let i = 0; i < 30; i++) assert.notEqual((await raw('POST', '/v1/auth/logout', { body: '{}', auth: i % 2 === 0 }))[0], 429);
    const [ls, lb] = await raw('POST', '/v1/auth/logout', { body: '{}' });
    assert.deepEqual([ls, lb.error.code], [429, 'rate_limited']);
    assert.equal((await raw('GET', '/v1/health'))[0], 200, 'other routes are not hit by the auth limit');
  } finally {
    server.close();
    store.close();
  }
});
