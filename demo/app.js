'use strict';

// Browser-only simulation of Shinzu Payment Gateway. The QRIS, unique-code and matching logic mirror
// src/qris.js, src/store.js and src/poller.js; GoBiz and the webhook receiver are simulated in memory.

/* ---------- QRIS (same algorithm as src/qris.js) ---------- */

function crc16(text) {
  let crc = 0xffff;
  for (const byte of new TextEncoder().encode(text)) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function parseTlv(payload) {
  const fields = [];
  let i = 0;
  while (i < payload.length) {
    const tag = payload.slice(i, i + 2);
    const len = payload.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(len)) throw new Error(`Malformed QRIS at position ${i}`);
    const value = payload.slice(i + 4, i + 4 + Number(len));
    if (value.length !== Number(len)) throw new Error(`QRIS truncated at tag ${tag}`);
    fields.push([tag, value]);
    i += 4 + value.length;
  }
  return fields;
}

const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;

function assertValid(qris) {
  const text = String(qris || '').trim();
  if (!/6304[0-9A-Fa-f]{4}$/.test(text)) throw new Error('QRIS does not end with a CRC tag (6304xxxx).');
  if (crc16(text.slice(0, -4)) !== text.slice(-4).toUpperCase()) throw new Error('QRIS CRC mismatch. Copy the static QRIS string again.');
  return text;
}

function toDynamic(staticQris, amount) {
  const fields = parseTlv(assertValid(staticQris)).filter(([tag]) => tag !== '63' && tag !== '54');
  const out = [];
  let placed = false;
  for (const [tag, v] of fields) {
    if (!placed && tag > '54') { out.push(['54', String(amount)]); placed = true; }
    out.push([tag, tag === '01' ? '12' : v]);
  }
  if (!placed) out.push(['54', String(amount)]);
  const body = out.map(([tag, v]) => tlv(tag, v)).join('') + '6304';
  return body + crc16(body);
}

// Fake merchant: the account info under tag 26 points to no real payment network, so no app can pay it.
const SAMPLE_QRIS = (() => {
  const body = tlv('00', '01') + tlv('01', '11')
    + tlv('26', tlv('00', 'COM.EXAMPLE.DEMO') + tlv('01', 'DEMO0001'))
    + tlv('52', '5812') + tlv('53', '360') + tlv('58', 'ID')
    + tlv('59', 'TOKO CONTOH') + tlv('60', 'JAKARTA') + tlv('61', '12345') + '6304';
  return body + crc16(body);
})();

/* ---------- helpers ---------- */

const $ = (id) => document.getElementById(id);
const rp = (n) => 'Rp' + Number(n).toLocaleString('id-ID');
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const clockText = (ms) => new Date(ms).toLocaleTimeString('en-GB');

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

/* ---------- simulated state ---------- */

const POLL_MS = 6000;
const CLOCK_SKEW_MS = 60 * 1000;
let offsetMs = 0; // "Fast-forward" moves the simulated clock, never the real one
const now = () => Date.now() + offsetMs;

const state = {
  bills: [],      // same fields as the invoices table
  feed: [],       // simulated GoBiz transaction feed
  selected: null,
  nextPollAt: null,
  callbackUrl: 'https://your-app.example/webhooks/qris'
};

const settings = () => ({
  staticQris: $('qrisStatic').value.trim(),
  uniqueMax: Math.min(999, Math.max(50, Number($('uniqueMax').value) || 499)),
  graceMs: Math.max(0, Number($('graceMin').value) || 0) * 60 * 1000,
  secret: $('secret').value
});

function merchantName(qris) {
  try { return parseTlv(qris).find(([t]) => t === '59')?.[1] || null; } catch { return null; }
}

/* ---------- log ---------- */

function log(kind, title, text, data) {
  const li = document.createElement('li');
  li.className = 'entry';
  const head = document.createElement('div');
  head.className = 'entry-head';
  const tag = document.createElement('span');
  tag.className = 'tag ' + kind;
  tag.textContent = { api: 'API', poll: 'GoBiz poll', pay: 'Customer', match: 'Match', nomatch: 'No match', webhook: 'Webhook', error: 'Error', clock: 'Clock' }[kind] || kind;
  const t = document.createElement('span');
  t.className = 'entry-title';
  t.textContent = title;
  const time = document.createElement('span');
  time.className = 'entry-time';
  time.textContent = clockText(now());
  head.append(tag, t, time);
  li.append(head);
  if (text) {
    const p = document.createElement('p');
    p.className = 'entry-text';
    p.textContent = text;
    li.append(p);
  }
  if (data) {
    const d = document.createElement('details');
    const s = document.createElement('summary');
    s.textContent = 'Show details';
    const pre = document.createElement('pre');
    pre.className = 'code';
    pre.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    d.append(s, pre);
    if (kind === 'webhook' || kind === 'api') d.open = kind === 'webhook';
    li.append(d);
  }
  $('log').prepend(li);
  $('logEmpty').hidden = true;
}

/* ---------- gateway behaviour (mirrors store.js / poller.js / server.js) ---------- */

function view(b) {
  return {
    id: b.id, reference: b.reference, description: null, status: b.status,
    base_amount: b.base_amount, unique_code: b.unique_code, amount: b.amount,
    qris: b.qris, pay_url: null, merchant_name: merchantName(settings().staticQris),
    created_at: iso(b.created_at), expires_at: iso(b.expires_at), paid_at: iso(b.paid_at), late: Boolean(b.late)
  };
}

function expire() {
  for (const b of state.bills) if (b.status === 'pending' && b.expires_at <= now()) {
    b.status = 'expired';
    log('clock', `${b.id} expired`, `A payment within LATE_GRACE_MIN still settles it, marked late.`);
  }
}

const matchable = () => state.bills.filter((b) => (b.status === 'pending' || b.status === 'expired') && b.expires_at + settings().graceMs > now());

function createBill(baseAmount, reference, minutes, withHook) {
  const { staticQris, uniqueMax, graceMs } = settings();
  const t = now();
  const taken = new Set(state.bills.filter((b) => (b.status === 'pending' || b.status === 'expired') && b.expires_at + graceMs > t).map((b) => b.amount));
  const free = [];
  for (let c = 1; c <= uniqueMax; c++) if (!taken.has(baseAmount + c)) free.push(c);
  if (!free.length) throw Object.assign(new Error('All unique codes for this amount are in use. Try again shortly.'), { code: 'unique_exhausted', status: 429 });
  const code = free[crypto.getRandomValues(new Uint32Array(1))[0] % free.length];
  const bill = {
    id: 'SPG-' + randHex(8).toUpperCase(),
    reference: reference || null,
    base_amount: baseAmount,
    unique_code: code,
    amount: baseAmount + code,
    qris: toDynamic(staticQris, baseAmount + code),
    status: 'pending',
    callback_url: withHook ? state.callbackUrl : null,
    created_at: t,
    expires_at: t + minutes * 60 * 1000,
    paid_at: null, tx_id: null, late: 0
  };
  state.bills.unshift(bill);
  return bill;
}

async function deliverWebhook(b) {
  const raw = JSON.stringify({
    id: 'evt_' + b.id,
    event: 'payment.paid',
    data: { id: b.id, reference: b.reference, status: 'paid', amount: b.amount, base_amount: b.base_amount, unique_code: b.unique_code, paid_at: iso(b.paid_at), late: Boolean(b.late) }
  });
  const ts = String(Math.floor(now() / 1000));
  const sig = await hmacHex(settings().secret, `${ts}.${raw}`);
  // Your app's side: recompute and compare, exactly like the README examples.
  const check = await hmacHex(settings().secret, `${ts}.${raw}`);
  log('webhook', `POST ${b.callback_url}`, `Your app verified the signature: ${check === sig ? 'valid' : 'INVALID'}. It answers 200, so the gateway stops retrying.`,
    `Content-Type: application/json\nX-Timestamp: ${ts}\nX-Signature: ${sig}\n\n${JSON.stringify(JSON.parse(raw), null, 2)}\n\n# X-Signature = hex HMAC-SHA256(WEBHOOK_SECRET, "${ts}." + raw body)`);
}

async function poll() {
  expire();
  const open = matchable();
  if (!open.length) return;
  const since = Math.min(...open.map((b) => b.created_at)) - CLOCK_SKEW_MS;
  const txs = state.feed.filter((tx) => tx.time >= since && tx.time <= now() + CLOCK_SKEW_MS);
  state.lastPollAt = now();
  // Quiet polls only update the status line; the log shows polls that bring something new.
  if (!txs.some((tx) => !tx.checked)) return;
  state.lastPollAt = null;
  log('poll', `Read GoBiz transactions`, `${open.length} open bill${open.length > 1 ? 's' : ''}, ${txs.length} transaction${txs.length === 1 ? '' : 's'} in the window.`,
    { request: 'GET merchant-analytics/v2/merchants/transactions', statuses: 'SETTLEMENT,CAPTURE', start_time: iso(since), end_time: iso(now() + CLOCK_SKEW_MS), transactions: txs.map((t) => ({ id: t.id, amount: t.amount, status: 'SETTLEMENT', time: iso(t.time) })) });

  const { graceMs } = settings();
  const used = new Set();
  for (const tx of txs) {
    if (tx.checked) continue;
    tx.checked = true;
    if (state.bills.some((b) => b.tx_id === tx.id)) continue;
    const b = open.find((i) => !used.has(i.id) && i.amount === tx.amount && tx.time >= i.created_at - CLOCK_SKEW_MS && tx.time <= i.expires_at + graceMs);
    if (!b) {
      log('nomatch', `${rp(tx.amount)} matches no open bill`, 'The amount must equal a bill\'s amount exactly (base + unique code) inside its time window. Handle it by hand from the GoBiz dashboard.');
      continue;
    }
    used.add(b.id);
    b.status = 'paid';
    b.paid_at = tx.time;
    b.tx_id = tx.id;
    b.late = tx.time > b.expires_at ? 1 : 0;
    log('match', `${b.id} paid${b.late ? ' (late)' : ''}`, `GoBiz transaction ${tx.id} of ${rp(tx.amount)} settled this bill. That transaction can never pay another bill.`);
    if (b.callback_url) await deliverWebhook(b);
  }
}

/* ---------- UI ---------- */

let billsKey = '';
function renderBills() {
  // Rebuild only on change, so the 1 s tick does not steal keyboard focus from the list.
  const key = state.selected + state.bills.map((b) => b.id + b.status + b.late).join();
  if (key === billsKey) return;
  billsKey = key;
  const ul = $('bills');
  ul.replaceChildren();
  for (const b of state.bills) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bill';
    btn.setAttribute('aria-current', String(b.id === state.selected));
    const amt = document.createElement('span');
    amt.className = 'bill-amt';
    amt.textContent = rp(b.amount);
    const chip = document.createElement('span');
    chip.className = 'chip ' + b.status;
    chip.textContent = b.status + (b.late ? ' · late' : '');
    const id = document.createElement('span');
    id.className = 'bill-id';
    id.textContent = b.id + (b.reference ? ' · ' : '');
    if (b.reference) {
      const ref = document.createElement('span');
      ref.className = 'bill-ref';
      ref.textContent = b.reference;
      id.append(ref);
    }
    btn.append(amt, chip, id);
    btn.addEventListener('click', () => { state.selected = b.id; render(); });
    li.append(btn);
    ul.append(li);
  }
  $('billsEmpty').hidden = state.bills.length > 0;
}

function renderPhone() {
  const b = state.bills.find((x) => x.id === state.selected);
  $('phoneEmpty').hidden = Boolean(b);
  $('phone').hidden = !b;
  $('payActions').hidden = !b;
  $('qrisRawBox').hidden = !b;
  if (!b) return;

  if ($('pQr').dataset.qris !== b.qris) {
    const qr = qrcode(0, 'M');
    qr.addData(b.qris);
    qr.make();
    $('pQr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $('pQr').dataset.qris = b.qris;
  }
  $('pMerchant').textContent = merchantName(b.qris) || 'Merchant';
  $('pAmount').textContent = rp(b.amount);
  $('pBreak').replaceChildren(`${rp(b.base_amount)} + unique code `, Object.assign(document.createElement('b'), { textContent: rp(b.unique_code) }));
  $('qrisRaw').textContent = b.qris;

  const open = b.status === 'pending' || b.status === 'expired';
  $('pQr').classList.toggle('dim', !open);
  const status = $('pStatus');
  status.className = 'status ' + b.status;
  status.textContent = {
    pending: 'Waiting for payment',
    expired: 'Expired. A payment now still counts as late until the grace period ends.',
    paid: `Paid${b.late ? ' (late)' : ''} at ${clockText(b.paid_at)}`,
    cancelled: 'Cancelled'
  }[b.status];

  const left = b.expires_at - now();
  const graceLeft = b.expires_at + settings().graceMs - now();
  $('pTimer').textContent = b.status === 'pending'
    ? `Expires in ${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`
    : b.status === 'expired' && graceLeft > 0 ? `Late payments accepted for ${Math.ceil(graceLeft / 60000)} more min` : '';

  $('payExact').textContent = `Pay ${rp(b.amount)} (exact)`;
  $('payBase').textContent = `Pay ${rp(b.base_amount)} (forgot the code)`;
  for (const id of ['payExact', 'payBase', 'customAmt']) $(id).disabled = b.status === 'paid' || b.status === 'cancelled';
  $('payCustom').querySelector('button').disabled = $('customAmt').disabled;
  $('skip').disabled = b.status !== 'pending';
  $('cancel').disabled = b.status !== 'pending';
}

function renderPoll() {
  const open = matchable().length;
  if (!open) {
    state.nextPollAt = null;
    $('pollLine').textContent = 'Idle: no open bills, GoBiz is not polled.';
    return;
  }
  if (!state.nextPollAt) state.nextPollAt = Date.now() + POLL_MS;
  const s = Math.max(0, Math.ceil((state.nextPollAt - Date.now()) / 1000));
  const last = state.lastPollAt ? ` Last poll ${clockText(state.lastPollAt)}: nothing new.` : '';
  $('pollLine').textContent = `${open} open bill${open > 1 ? 's' : ''}. Next GoBiz poll in ${s}s (POLL_MS=${POLL_MS}).${last}`;
}

function render() { renderBills(); renderPhone(); renderPoll(); }

function customerPays(amount) {
  const tx = { id: 'GOBIZ-' + randHex(6).toUpperCase(), amount, time: now() };
  state.feed.push(tx);
  log('pay', `Customer paid ${rp(amount)}`, 'The money lands in the merchant\'s GoPay account. The gateway learns about it on its next GoBiz poll.');
  render();
}

function validateQris() {
  const q = $('qrisStatic').value.trim();
  const info = $('qrisInfo');
  try {
    assertValid(q);
    const f = Object.fromEntries(parseTlv(q));
    info.textContent = `Valid. Merchant: ${f['59'] || '?'}, ${f['60'] || '?'}. Type: ${f['01'] === '11' ? 'static' : f['01'] === '12' ? 'dynamic' : '?'}.`;
    info.style.color = '';
    $('qrisWarn').hidden = q === SAMPLE_QRIS;
    return true;
  } catch (err) {
    info.textContent = err.message;
    info.style.color = 'var(--danger)';
    $('qrisWarn').hidden = true;
    return false;
  }
}

/* ---------- events ---------- */

$('create').addEventListener('submit', (e) => {
  e.preventDefault();
  const err = $('formError');
  err.hidden = true;
  const amount = Math.round(Number($('amount').value));
  const reference = $('reference').value.trim().slice(0, 100);
  const minutes = Number($('expires').value);
  const withHook = $('withHook').checked;
  const request = { amount, ...(reference && { reference }), ...(withHook && { callback_url: state.callbackUrl }), expires_in: minutes };
  const fail = (status, code, message) => {
    err.textContent = message;
    err.hidden = false;
    log('error', `POST /v1/invoices → ${status}`, message, { request, response: { error: { message, code } } });
  };
  if (!Number.isSafeInteger(amount) || amount < 1000 || amount > 10000000) return fail(422, 'validation_error', 'Amount must be between Rp1000 and Rp10000000.');
  if (!validateQris()) return fail(500, 'internal', 'QRIS_STATIC is not valid. Fix it in Gateway settings.');
  try {
    const b = createBill(amount, reference, minutes, withHook);
    state.selected = b.id;
    log('api', `POST /v1/invoices → 201`, `Unique code ${b.unique_code} picked at random from the free ones, so this bill's amount is ${rp(b.amount)}.`, { request, response: view(b) });
    render();
  } catch (ex) {
    fail(ex.status || 500, ex.code || 'internal', ex.message);
  }
});

$('payExact').addEventListener('click', () => { const b = state.bills.find((x) => x.id === state.selected); if (b) customerPays(b.amount); });
$('payBase').addEventListener('click', () => { const b = state.bills.find((x) => x.id === state.selected); if (b) customerPays(b.base_amount); });
$('payCustom').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = Math.round(Number($('customAmt').value));
  if (v > 0) { customerPays(v); $('customAmt').value = ''; }
});

$('skip').addEventListener('click', () => {
  const b = state.bills.find((x) => x.id === state.selected);
  if (!b || b.status !== 'pending') return;
  offsetMs += Math.max(0, b.expires_at - now()) + 1000;
  log('clock', 'Simulated clock moved to just after expiry', 'Only this page\'s clock moved. Pay now to see a late payment.');
  expire();
  render();
});

$('cancel').addEventListener('click', () => {
  const b = state.bills.find((x) => x.id === state.selected);
  if (!b || b.status !== 'pending') return;
  b.status = 'cancelled';
  log('api', `POST /v1/invoices/${b.id}/cancel → 200`, 'Its amount is free again for new bills.', { response: view(b) });
  render();
});

$('clearLog').addEventListener('click', () => { $('log').replaceChildren(); $('logEmpty').hidden = false; });

$('qrisStatic').addEventListener('input', validateQris);
$('qrisReset').addEventListener('click', () => { $('qrisStatic').value = SAMPLE_QRIS; validateQris(); });

$('qrisStatic').value = SAMPLE_QRIS;
validateQris();
render();

// One-second UI tick; the GoBiz poll itself runs every POLL_MS and only while a bill is open.
let polling = false;
setInterval(async () => {
  if (state.nextPollAt && Date.now() >= state.nextPollAt && !polling) {
    polling = true;
    try { await poll(); } catch (e) { log('error', 'Poll failed', e.message); }
    state.nextPollAt = null;
    polling = false;
  }
  render();
}, 1000);
