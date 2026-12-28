'use strict';

const crypto = require('node:crypto');

const PAID_STATUSES = new Set(['settlement', 'capture']);
const CLOCK_SKEW_MS = 60 * 1000;
const WEBHOOK_MAX_ATTEMPTS = 10;

/** Body + headers of the payment.paid callback. Signature = hex HMAC-SHA256 of "<timestamp>.<raw body>". */
function signedEvent(inv, secret, now = Date.now()) {
  const raw = JSON.stringify({
    id: 'evt_' + inv.id,
    event: 'payment.paid',
    data: {
      id: inv.id,
      reference: inv.reference,
      status: 'paid',
      amount: inv.amount,
      base_amount: inv.base_amount,
      unique_code: inv.unique_code,
      paid_at: new Date(inv.paid_at).toISOString(),
      late: Boolean(inv.late),
      provider: inv.provider ?? 'gobiz'
    }
  });
  const ts = String(Math.floor(now / 1000));
  const signature = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  return { raw, headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': signature } };
}

/** Pair each settled transaction with the one open bill of the same amount in its time window. */
function match(invoices, txs, graceMs) {
  const pairs = [];
  const used = new Set();
  for (const tx of txs) {
    if (!PAID_STATUSES.has(tx.status) || !Number.isFinite(tx.time) || !Number.isFinite(tx.amount)) continue;
    const inv = invoices.find((i) => !used.has(i.id) && i.amount === tx.amount
      && tx.time >= i.created_at - CLOCK_SKEW_MS && tx.time <= i.expires_at + graceMs);
    if (inv) { used.add(inv.id); pairs.push([inv, tx]); }
  }
  return pairs;
}

function createPoller({ store, gobiz, graceMs, intervalMs, webhookSecret, callbackHeaders = {}, fetch: fetchImpl = globalThis.fetch, log = () => {} }) {
  let timer = null;
  let lastError = null;
  let lastPollAt = null;

  async function deliverWebhooks() {
    for (const inv of store.webhookDue(WEBHOOK_MAX_ATTEMPTS)) {
      const { raw, headers } = signedEvent(inv, webhookSecret);
      let ok = false;
      try {
        // Signed headers win over CALLBACK_HEADERS_JSON so a config typo cannot break the signature.
        const res = await fetchImpl(inv.callback_url, { method: 'POST', headers: { ...callbackHeaders, ...headers }, body: raw, signal: AbortSignal.timeout(10000) });
        ok = res.ok;
      } catch {}
      // Backoff 30 s, 60 s, 2 min ... capped at 30 min.
      store.webhookResult(inv.id, ok, Date.now() + Math.min(30 * 60e3, 30e3 * 2 ** inv.webhook_attempts));
      if (!ok) log(`webhook ${inv.id} failed (attempt ${inv.webhook_attempts + 1})`);
    }
  }

  async function tick() {
    store.expire();
    const open = store.matchable();
    if (open.length && gobiz?.loggedIn) {
      const since = Math.min(...open.map((i) => i.created_at)) - CLOCK_SKEW_MS;
      try {
        const txs = await gobiz.transactions(since, Date.now() + CLOCK_SKEW_MS);
        for (const [inv, tx] of match(open, txs, graceMs)) {
          if (store.markPaid(inv.id, tx)) log(`PAID ${inv.id} Rp${inv.amount} (tx ${tx.id})`);
        }
        lastError = null;
        lastPollAt = Date.now();
      } catch (err) {
        if (lastError !== err.message) log(`failed to fetch transactions: ${err.message}`);
        lastError = err.message;
      }
    }
    await deliverWebhooks();
  }

  function loop() {
    // GoBiz is only asked while a bill is open; nothing open means no traffic to the account.
    timer = setTimeout(() => tick().catch((e) => log(`tick error: ${e.message}`)).finally(loop), intervalMs);
  }

  return {
    tick,
    start() { if (!timer) loop(); },
    stop() { clearTimeout(timer); timer = null; },
    get lastError() { return lastError; },
    get lastPollAt() { return lastPollAt; }
  };
}

module.exports = { createPoller, match, signedEvent };
