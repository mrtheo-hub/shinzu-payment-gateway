'use strict';

// Live test against a running gateway: make one bill, save its QR as data/test-qr.gif, wait until paid.
// Usage: npm run try -- 1000 [gobiz|dana] [idempotency-key]

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../src/config');

(async () => {
  const cfg = loadConfig();
  const base = `http://127.0.0.1:${cfg.port}`;
  const headers = { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' };
  const amount = Number(process.argv[2] || 1000);

  const health = await fetch(`${base}/v1/health`, { headers }).then((r) => r.json()).catch(() => null);
  if (!health) throw new Error(`Gateway is not running at ${base}. In another terminal run: npm start`);
  const provider = process.argv[3] || health.default_provider || 'gobiz';
  if (provider !== 'gobiz' && provider !== 'dana') throw new Error('Provider must be gobiz or dana.');
  if (provider === 'gobiz' && health.gobiz !== 'ok') throw new Error('Gateway is not logged in to GoBiz. Run: npm run login');
  if (provider === 'dana') {
    if (health.dana !== 'configured') throw new Error('DANA is not configured.');
    if (!process.argv[4]) throw new Error('Pass an idempotency key for DANA and reuse it on retry: npm run try -- 1000 dana test-order-001');
    headers['idempotency-key'] = process.argv[4];
  }

  const res = await fetch(`${base}/v1/invoices`, { method: 'POST', headers, body: JSON.stringify({ amount, reference: 'TEST-LOCAL', expires_in: 15, provider }) });
  const inv = await res.json();
  if (!res.ok) throw new Error(inv.error?.message || `HTTP ${res.status}`);
  if (inv.status !== 'pending' || !inv.qris) {
    console.log(`Bill ${inv.id}: ${inv.status}`);
    return;
  }

  const qr = require('qrcode-generator')(0, 'M');
  qr.addData(inv.qris);
  qr.make();
  const file = path.join(path.dirname(cfg.dbFile), 'test-qr.gif');
  fs.writeFileSync(file, Buffer.from(qr.createDataURL(8, 4).split(',')[1], 'base64'));

  const suffix = inv.unique_code ? ` (Rp${inv.base_amount} + unique code ${inv.unique_code})` : '';
  console.log(`Bill ${inv.id}: pay EXACTLY Rp${inv.amount.toLocaleString('id-ID')}${suffix}`);
  console.log(`QR: ${file}  (open the image and scan it with any e-wallet or banking app)`);
  console.log(`Valid until ${new Date(inv.expires_at).toLocaleTimeString('id-ID')}. Waiting for payment...`);

  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    const now = await fetch(`${base}/v1/invoices/${inv.id}`, { headers }).then((r) => r.json());
    if (now.status === 'paid') { console.log(`PAID ${now.paid_at}${now.late ? ' (late)' : ''}`); break; }
    if (now.status !== 'pending' && (provider === 'dana' || now.status !== 'expired')) { console.log(`Status: ${now.status}`); break; }
    process.stdout.write('.');
  }
})().catch((err) => { console.error(err.message); process.exitCode = 1; });
