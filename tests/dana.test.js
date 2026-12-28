'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Dana } = require('../src/dana');
const { openStore } = require('../src/store');
const { createServer } = require('../src/server');
const { createPoller } = require('../src/poller');
const { crc16, toDynamic } = require('../src/qris');

const keys = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const merchant = keys();
const danaKeys = keys();
const apiKey = 'fixture-key-not-for-production';
const merchantId = 'fixture-merchant';
const storeId = 'fixture-shop';
const partnerId = 'fixture-partner';
const channelId = '12345';
const notifyPath = '/v1.0/debit/notify';
const generatePath = '/v1.0/qr/qr-mpm-generate.htm';
const queryPath = '/rest/v1.1/debit/status';
const staticBody = '00020101021126570011ID.DANA.WWW011893600915000000000102090000000010303UMI5204581253033605802ID5909TOKO TEST6007JAKARTA6304';
const mockQr = (amount) => toDynamic(staticBody + crc16(staticBody), amount);
const json = (body) => Response.json(body);
const timestamp = () => new Date(Date.now() + 25200000).toISOString().slice(0, 19) + '+07:00';
const signable = (pathname, raw, time) =>
  Buffer.from('POST:' + pathname + ':' + crypto.createHash('sha256').update(raw).digest('hex') + ':' + time);

function verifyRequest({ url, init, expectedPath }) {
  const endpoint = new URL(url);
  assert.equal(endpoint.origin, 'https://api.sandbox.dana.id');
  assert.equal(endpoint.pathname, expectedPath);
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['x-partner-id'], partnerId);
  assert.equal(init.headers['channel-id'], channelId);
  assert.match(init.headers['x-external-id'], /^[0-9a-f-]{36}$/);
  assert.match(init.headers['x-timestamp'], /\+07:00$/);
  assert.ok(crypto.verify('RSA-SHA256', signable(endpoint.pathname, init.body, init.headers['x-timestamp']),
    merchant.publicKey, Buffer.from(init.headers['x-signature'], 'base64')));
  return JSON.parse(init.body);
}

async function start({ file, upstream, gobiz = null, callbackFetch = async () => json({}) }) {
  const dana = new Dana({
    environment: 'sandbox', merchantId, storeId, partnerId, channelId,
    privateKey: merchant.privateKey, publicKey: danaKeys.publicKey, fetch: upstream
  });
  const store = openStore(file, { graceMs: 60000, uniqueMax: 499 });
  const poller = createPoller({ store, gobiz, graceMs: 60000, intervalMs: 5000, webhookSecret: 'fixture-webhook', fetch: callbackFetch });
  const server = createServer({ store, gobiz, dana, defaultProvider: 'dana', poller, apiKey,
    staticQris: staticBody + crc16(staticBody) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, route, body, headers = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { http: response.status, data: await response.json(), timestamp: response.headers.get('x-timestamp') };
  };
  const auth = { authorization: 'Bearer ' + apiKey };
  return {
    store, poller,
    create: (key, amount = 10000, extra = {}) =>
      call('POST', '/v1/invoices', { amount, ...extra }, { ...auth, 'idempotency-key': key }),
    get: (id) => call('GET', '/v1/invoices/' + id, undefined, auth),
    post: (route, body) => call('POST', route, body, auth),
    notify: (body, signingKey = danaKeys.privateKey, signedBody = body) => {
      const ts = timestamp();
      const signature = crypto.sign('RSA-SHA256', signable(notifyPath, JSON.stringify(signedBody), ts), signingKey).toString('base64');
      return call('POST', notifyPath, body, { 'x-partner-id': partnerId, 'x-timestamp': ts, 'x-signature': signature });
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      store.close();
    }
  };
}

function notifyInvoice(invoice, overrides = {}) {
  return {
    merchantId,
    externalStoreId: storeId,
    originalPartnerReferenceNo: invoice.id,
    originalReferenceNo: 'dana-fixture-ref',
    amount: { value: '10000.00', currency: 'IDR' },
    latestTransactionStatus: '00',
    finishedTime: timestamp(),
    ...overrides
  };
}

test('DANA invoices settle only on matching signed final evidence and send one downstream webhook', async (t) => {
  let creates = 0;
  const callbacks = [];
  const gateway = await start({
    file: ':memory:',
    gobiz: { loggedIn: true, transactions: async () => assert.fail('GoBiz must not look up DANA invoices') },
    async upstream(url, init) {
      const body = verifyRequest({ url, init, expectedPath: generatePath });
      assert.equal(body.merchantId, merchantId);
      assert.equal(body.storeId, storeId);
      assert.deepEqual(body.amount, { value: '10000.00', currency: 'IDR' });
      assert.match(body.validityPeriod, /\+07:00$/);
      assert.ok(body.partnerReferenceNo.length <= 25);
      creates++;
      return json({ responseCode: '2004700', qrContent: mockQr(10000) });
    },
    async callbackFetch(url, init) {
      callbacks.push({ url, body: JSON.parse(init.body) });
      return json({});
    }
  });
  t.after(() => gateway.close());
  assert.equal((await gateway.create('')).http, 422);
  assert.equal((await gateway.create('fractional', 10000.1)).http, 422);
  const [a, replay] = await Promise.all([
    gateway.create('dana-key', 10000, { callback_url: 'https://merchant.example/notify' }),
    gateway.create('dana-key', 10000, { callback_url: 'https://merchant.example/notify' })
  ]);
  const inv = a.data;
  assert.equal(a.http, 201);
  assert.equal(inv.id, replay.data.id);
  assert.equal(creates, 1);
  assert.equal(inv.provider, 'dana');
  assert.equal(inv.unique_code, 0);
  assert.equal(inv.amount, 10000);
  assert.equal(inv.qris, mockQr(10000));
  assert.equal((await gateway.create('dana-key', 11000)).data.error.code, 'idempotency_conflict');
  assert.equal((await gateway.create('dana-key', 10000, { provider: 'gobiz' })).data.error.code, 'idempotency_conflict');
  assert.equal((await gateway.post('/v1/invoices/' + inv.id + '/cancel')).data.error.code, 'dana_cancel_unsupported');

  const fresh = await gateway.create('second-invoice');
  assert.equal(fresh.data.amount, inv.amount);
  const event = notifyInvoice(inv);
  assert.equal((await gateway.notify(event, merchant.privateKey)).http, 401);
  assert.equal((await gateway.notify({ ...event, amount: { value: '1.00', currency: 'IDR' } }, danaKeys.privateKey, event)).http, 401);
  assert.equal((await gateway.notify(notifyInvoice(inv, { merchantId: 'wrong' }))).http, 400);
  assert.equal((await gateway.notify(notifyInvoice(inv, { amount: { value: '10001.00', currency: 'IDR' } }))).http, 500);
  assert.equal((await gateway.notify(notifyInvoice(inv, { latestTransactionStatus: '02' }))).http, 200);
  assert.equal((await gateway.get(inv.id)).data.status, 'pending');
  await gateway.poller.tick();
  assert.equal(callbacks.length, 0);
  const ack = await gateway.notify(event);
  assert.equal(ack.data.responseCode, '2005600');
  assert.match(ack.timestamp, /\+07:00$/);
  assert.equal((await gateway.notify(event)).http, 200);
  assert.equal((await gateway.notify(notifyInvoice(fresh.data))).http, 500);
  assert.equal((await gateway.get(fresh.data.id)).data.status, 'pending');
  assert.equal((await gateway.get(inv.id)).data.status, 'paid');
  await gateway.poller.tick();
  await gateway.poller.tick();
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].body.data.provider, 'dana');
});

test('a lost Generate response preserves the DANA reference and request body across restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-dana-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'journal.db');
  let initial;
  let initialExternal;
  const first = await start({
    file,
    async upstream(url, init) {
      initial = verifyRequest({ url, init, expectedPath: generatePath });
      initialExternal = init.headers['x-external-id'];
      throw new Error('Simulated lost response');
    }
  });
  try {
    assert.equal((await first.create('retry-key')).data.error.code, 'dana_error');
  } finally {
    await first.close();
  }
  const second = await start({
    file,
    async upstream(url, init) {
      assert.deepEqual(verifyRequest({ url, init, expectedPath: generatePath }), initial);
      assert.notEqual(init.headers['x-external-id'], initialExternal);
      return json({ responseCode: '2004700', qrContent: mockQr(10000), partnerReferenceNo: initial.partnerReferenceNo });
    }
  });
  try {
    const recovered = await second.create('retry-key');
    assert.equal(recovered.data.id, initial.partnerReferenceNo);
    assert.equal(recovered.data.status, 'pending');
  } finally {
    await second.close();
  }
});

test('authenticated Query checks final status, reference and exact amount', async (t) => {
  let result = { status: '02', amount: '10000.00', otherInvoice: false };
  const gateway = await start({
    file: ':memory:',
    async upstream(url, init) {
      if (new URL(url).pathname === generatePath) {
        verifyRequest({ url, init, expectedPath: generatePath });
        return json({ responseCode: '2004700', qrContent: mockQr(10000), referenceNo: 'dana-query-ref' });
      }
      const body = verifyRequest({ url, init, expectedPath: queryPath });
      assert.equal(body.serviceCode, '47');
      assert.equal(body.merchantId, merchantId);
      return json({
        responseCode: '2005500',
        originalPartnerReferenceNo: result.otherInvoice ? 'another-invoice' : body.originalPartnerReferenceNo,
        originalReferenceNo: 'dana-query-ref',
        latestTransactionStatus: result.status,
        transAmount: { currency: 'IDR', value: result.amount },
        paidTime: timestamp()
      });
    }
  });
  t.after(() => gateway.close());
  const { data: inv } = await gateway.create('query-key');
  const route = '/v1/invoices/' + inv.id + '/refresh';
  assert.equal((await gateway.post(route)).data.status, 'pending');
  result = { status: '00', amount: '10001.00', otherInvoice: false };
  assert.equal((await gateway.post(route)).data.error.code, 'dana_payment_mismatch');
  result = { status: '00', amount: '10000.00', otherInvoice: true };
  assert.equal((await gateway.post(route)).data.error.code, 'dana_error');
  result.otherInvoice = false;
  assert.equal((await gateway.post(route)).data.status, 'paid');
});

test('an existing database upgrades old invoices as GoBiz', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'old.db');
  const initial = openStore(file, { graceMs: 60000, uniqueMax: 499 });
  const old = initial.create({ baseAmount: 10000, expiresInMs: 60000, makeQris: mockQr });
  initial.db.exec('ALTER TABLE invoices DROP COLUMN provider_reference; ALTER TABLE invoices DROP COLUMN provider');
  initial.close();
  const updated = openStore(file, { graceMs: 60000, uniqueMax: 499 });
  try {
    assert.equal(updated.get(old.id).provider, 'gobiz');
    assert.equal(updated.matchable()[0].id, old.id);
    assert.equal(updated.markPaid(old.id, { id: 'legacy-trans', time: Date.now() }), true);
  } finally {
    updated.close();
  }
});
