<div align="center">

# Shinzu Payment Gateway

**Self-hosted dynamic QRIS for GoPay / GoBiz and DANA merchants.**
Create a QRIS per order and receive a signed webhook when payment is confirmed.

[![License: MIT](https://img.shields.io/badge/license-MIT-0f766e.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.12-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org)
[![Tests](https://img.shields.io/badge/tests-node%3Atest-2563eb.svg)](tests/)
[![Storage](https://img.shields.io/badge/storage-SQLite-003B57.svg?logo=sqlite&logoColor=white)](#how-it-works)
[![AI ready](https://img.shields.io/badge/AI%20agents-llms--full.txt-7c3aed.svg)](llms-full.txt)

**[Try the GoBiz simulator](https://shinzu-payment-gateway-demo.vercel.app)** · [Quick start](#quick-start) · [DANA setup](docs/dana.md) · [API](#api-reference) · [Webhook](#webhook) · [FAQ](#faq) · [Bahasa Indonesia](#bahasa-indonesia-ringkas)

</div>

> **DANA is under development.** The QRIS Acquirer integration is available for testing. Live payment confirmation is still unverified, and session-based transaction lookup for DANA Bisnis is still being evaluated.

---

> **Try it without installing anything:** [shinzu-payment-gateway-demo.vercel.app](https://shinzu-payment-gateway-demo.vercel.app) runs the whole flow in your browser. Create a bill, pay it as the customer, and watch the GoBiz poll, the match and the signed webhook. No account, no real money. Source in [`demo/`](demo/).

---

## Features

| Provider | QRIS and amount | How the gateway confirms payment |
|---|---|---|
| `gobiz` | GoPay merchant QRIS with an added unique amount code | Settled transactions in the GoBiz feed |
| `dana` | Official DANA QRIS Acquirer MPM, exact amount | Signed Finish Notify or explicit Query Payment |

Both QRIS providers can accept payment from participating banking and wallet apps, including DANA. Choose the provider based on the **merchant account receiving the money**. [DANA QRIS setup](docs/dana.md)

| | |
|---|---|
| **Dynamic QRIS per bill** | Built from your GoPay merchant QRIS or issued directly by DANA. |
| **Unique-code matching** | GoBiz bills get base + Rp1..499, reserved through the expiry grace period. |
| **Paid status from GoBiz** | Reads your GoBiz transaction feed, only while a bill is open. No PSP account needed. |
| **Signed webhooks** | `payment.paid` with HMAC-SHA256, timestamp, retry with backoff up to 10 times. |
| **Safe by default** | Localhost only, Bearer API key, Host guard, body cap, rate-limited login, one transaction can pay one bill. |
| **Tiny footprint** | One Node.js process plus one SQLite file. Roughly 40–70 MB RAM. |
| **AI-agent ready** | [`llms-full.txt`](llms-full.txt): paste it into Claude, ChatGPT or Cursor and ask it to integrate. |

---

## What it solves

For a **static GoPay merchant QRIS** (GoBiz), the gateway identifies orders by exact amount:

1. For every bill it builds a **dynamic QRIS** from your static one, with a fixed amount.
2. It adds a small **unique code** (Rp1 to Rp499 by default) so no two open bills share the same amount.
3. It checks your **GoBiz transaction feed** and marks the bill paid when that exact amount settles.
4. It calls your **webhook** with a signed `payment.paid` event.

For **DANA QRIS Acquirer**, DANA generates the QR and matches payments by a unique invoice reference. Money goes to the configured provider's merchant account.

It is a single Node.js process with a SQLite file. One install can serve one merchant account per enabled provider. Run it next to your app.

> **Using an AI coding agent?** Give it [`llms-full.txt`](llms-full.txt). It is one plain-text file with everything an agent needs to install, configure and integrate this gateway. See [Using an AI agent](#using-an-ai-agent).

---

## Works with your stack, not ours

The gateway is a plain local HTTP API. It does not care what your shop is built with, and it does not assume any folder layout, database, framework, bot or pay page.

- **Any language** that can send an HTTP request and compute HMAC-SHA256: Node.js, PHP/Laravel, Python, Go, Java, .NET, Ruby...
- **Any kind of app**: web shop, Discord or Telegram bot, POS, mobile backend, WhatsApp bot, internal tool.
- **Your own data model**: store the bill `id` and `amount` wherever your orders live. Use your own order id as `reference` and `Idempotency-Key`.
- **Your own UI**: render the `qris` string with any QR library, in any design. `PAY_URL_TEMPLATE` is optional.
- **Your own deployment**: same machine, Docker, systemd, pm2, a panel host. Only rule: your app reaches it on localhost or a private network.

The examples below are starting points. Adapt them to how your code already works.

---

## Read this first

> [!WARNING]
> **The GoBiz API used here is unofficial.** The gateway logs in and reads transactions the same way the GoBiz web dashboard does. Gojek/GoTo does not document or support this. They can change it, break it, or limit or suspend your merchant account at any time, without notice.

> [!IMPORTANT]
> **You are responsible for your account and for legal compliance.** That includes your agreement with GoTo/GoPay, Bank Indonesia rules on QRIS, tax, and consumer protection law where you sell. Check these before you use this in production.

> [!CAUTION]
> **`data/gobiz-session.json` holds live login tokens for your merchant account.** Anyone with that file can read your transactions. Never commit it, share it, or put it in a public backup.

- **This software does not hold funds.** It creates QRIS invoices and reconciles evidence from your configured provider.
- No warranty. See [LICENSE](LICENSE).

---

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant App as Your app
    participant GW as Gateway (127.0.0.1:8787)
    participant C as Customer
    participant GB as GoBiz

    App->>GW: POST /v1/invoices {amount: 50000}
    Note over GW: pick unique code 137<br/>static QRIS + tag 54 "50137" + new CRC
    GW-->>App: {id, amount: 50137, qris}
    App->>C: show QR, "pay exactly Rp50.137"
    C->>GB: pays with any QRIS app
    loop every 6 s while a bill is open
        GW->>GB: read transaction feed
    end
    Note over GW: SETTLEMENT of 50137 found in the time window
    GW->>App: POST payment.paid (HMAC signed)
```

- **QRIS (EMVCo)**: a static QRIS has tag `01 = 11` and no amount. The gateway sets `01 = 12`, inserts tag `54` with the amount, and recomputes the CRC-16 in tag `63`. The merchant data is unchanged, so the money goes to the same account.
- **Unique code**: the final amount is `base + code`. A code stays reserved until the bill's grace period ends, so two open bills never share an amount.
- **Polling**: GoBiz is only asked while at least one bill is open. With no open bills there is no traffic to your account.
- **Storage**: SQLite (`data/gateway.db`). A GoBiz transaction id can pay only one bill, enforced by a unique index, so this holds across restarts.

---

## Quick start

Use the [DANA setup guide](docs/dana.md) for a DANA-only or dual-provider installation.

For GoBiz, use **Node.js 22.12 or newer**, a GoPay merchant account with GoBiz login (phone + OTP), and your static QRIS. `better-sqlite3` ships prebuilt binaries for common platforms. Elsewhere it needs a C++ build toolchain.

```bash
git clone https://github.com/mrtheo-hub/shinzu-payment-gateway.git
cd shinzu-payment-gateway
npm install
cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
```

1. **Fill in `.env`**:
   - `API_KEY` and `WEBHOOK_SECRET`: two different random strings, 24+ characters each:
     ```bash
     node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
     ```
   - `QRIS_STATIC`: scan your printed merchant QR with any QR reader app and copy the **text**. It starts with `000201` and ends with `6304` plus 4 hex characters. The gateway checks the CRC on start.
2. **Log in to GoBiz** (once):
   ```bash
   npm run login
   ```
   Enter the GoBiz phone number, then the OTP you receive. Tokens are saved to `data/gobiz-session.json`. The gateway refreshes them on its own. You can also log in over HTTP while it runs (see `/v1/auth/*`).
3. **Start it**:
   ```bash
   npm start
   ```
   It listens on `127.0.0.1:8787` only.
4. **Try a real payment** (optional, in another terminal):
   ```bash
   npm run try -- 1000
   ```
   It creates a Rp1.000 bill, saves the QR as `data/test-qr.gif`, and waits until you pay it.

Run it under a process manager (systemd, pm2, Docker, Pterodactyl...) so it restarts on crash. Resource use is small: roughly 40–70 MB RAM, near-zero CPU, a database of a few MB.

---

## Configuration

All settings come from environment variables or `.env` in the project folder.

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Listen address. Keep it on localhost. |
| `PORT` | `8787` | Listen port. |
| `API_KEY` | — **required** | Bearer key for every API call. 24+ chars. |
| `WEBHOOK_SECRET` | — **required** | HMAC key for webhook signatures. 24+ chars. |
| `QRIS_STATIC` | for GoBiz | Your static GoPay merchant QRIS text (`000201...6304XXXX`). |
| `DEFAULT_PROVIDER` | GoBiz if configured, otherwise DANA | Provider for invoice requests that omit `provider`. |
| `DANA_ENABLED` | `false` | Enable the official DANA QRIS adapter. See [DANA credentials and webhook settings](docs/dana.md). |
| `POLL_MS` | `6000` | GoBiz poll interval while a bill is open. Minimum 5000. |
| `LATE_GRACE_MIN` | `30` | Minutes after expiry in which a payment still settles the bill (marked `late`). |
| `UNIQUE_MAX` | `499` | Unique codes are `1..UNIQUE_MAX` rupiah. Clamped to 50..999. |
| `GOBIZ_AMOUNT_DIVISOR` | `100` | The feed sends amounts in sen. Set `1` if GoBiz ever sends rupiah. |
| `GOBIZ_APP_VERSION` | built-in | `x-appversion` header for GoBiz login calls. Change only if login breaks. |
| `DATA_DIR` | `./data` | Folder for `gateway.db` and `gobiz-session.json`. |
| `PAY_URL_TEMPLATE` | empty | Your own pay page, e.g. `https://shop.example.com/pay/{id}`. Empty = `pay_url: null`. |
| `CALLBACK_HEADERS_JSON` | empty | Extra headers on every webhook POST, e.g. `{"x-proxy-secret":"..."}`. |

---

## API reference

Base URL: `http://127.0.0.1:8787`. Every request needs `Authorization: Bearer <API_KEY>`, except `GET /v1/health` without that header, which answers only `{"ok": true}`.

Guards:
- Requests whose `Host` is not `127.0.0.1`, `localhost` or `[::1]` get `403 forbidden_host` (DNS-rebinding guard).
- Bodies are capped at 16 KB.
- `/v1/auth/*` allows 30 requests per IP per 10 minutes.

Errors look like `{"error": {"message": "...", "code": "..."}}`. Codes: `unauthorized`, `forbidden_host`, `validation_error`, `not_found`, `conflict`, `gobiz_login_required`, `unique_exhausted`, `rate_limited`, `gobiz_error`, `internal`.

### `POST /v1/invoices`

Send `"provider": "dana"` to use DANA QRIS Acquirer with an `Idempotency-Key`. The amount is exact, `unique_code` is `0`, and `qris` comes from DANA. GoBiz remains the default when both providers are configured, unless changed via `DEFAULT_PROVIDER`. Responses include `provider`. See [DANA setup and examples](docs/dana.md).

Create a bill.

```json
{
  "amount": 50000,
  "reference": "ORDER-1001",
  "description": "2x Coffee",
  "callback_url": "https://shop.example.com/webhooks/qris",
  "expires_in": 15
}
```

| Field | Required | Notes |
|---|---|---|
| `amount` | yes | Base amount in rupiah, 1.000 to 10.000.000. The unique code is added on top. |
| `reference` | no | Your order id, up to 100 chars. Returned in the webhook. |
| `description` | no | Up to 200 chars. |
| `callback_url` | no | `http(s)` URL for the `payment.paid` webhook. |
| `expires_in` | no | Minutes, 5 to 60. Default 15. |

Optional header `Idempotency-Key`: the same key returns the same bill instead of creating a new one.

Response `201`:

```json
{
  "id": "SPG-9F3A1C0B7D2E4A61",
  "reference": "ORDER-1001",
  "description": "2x Coffee",
  "status": "pending",
  "base_amount": 50000,
  "unique_code": 137,
  "amount": 50137,
  "qris": "00020101021226...6304ABCD",
  "pay_url": null,
  "merchant_name": "TOKO CONTOH",
  "created_at": "2026-12-01T10:00:00.000Z",
  "expires_at": "2026-12-01T10:15:00.000Z",
  "paid_at": null,
  "late": false
}
```

Show `qris` as a QR code (any QR library) and tell the customer to pay **exactly** `amount`. Most QRIS apps fill the amount in for them.

Returns `503 gobiz_login_required` when the gateway is not logged in, because it could not confirm payment. Returns `429 unique_exhausted` when every unique code for that base amount is in use.

### `GET /v1/invoices/:id`

Same shape as above. `status` is `pending`, `paid`, `expired` or `cancelled`.

### `POST /v1/invoices/:id/cancel`

GoBiz only. DANA invoices return `409 dana_cancel_unsupported`. To reconcile a DANA invoice on demand, call `POST /v1/invoices/:id/refresh`. It checks DANA and returns the saved invoice. A missing or delayed notification never marks an invoice paid by itself.

Cancels a `pending` bill. Anything else returns `409 conflict`.

### `GET /v1/health`

With the API key:

```json
{
  "ok": true,
  "gobiz": "ok",
  "merchant_id": "...",
  "session_updated_at": "2026-12-01T09:00:00.000Z",
  "pending": 2,
  "last_error": null,
  "last_poll_at": "2026-12-01T10:01:12.000Z",
  "version": "1.0.0"
}
```

`gobiz` becomes `login_required` when the refresh token dies. Log in again then.

### GoBiz login over HTTP

Use these if you want a login screen in your own admin panel instead of `npm run login`.

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/v1/auth/otp` | `{"phone": "08123456789"}` | `{"login_id", "expires_at"}`. GoBiz sends the OTP. Max 3 requests per 10 min. |
| POST | `/v1/auth/verify` | `{"login_id", "otp"}` | `{"ok": true, "merchant_id"}`. The running gateway uses the new session at once. Max 5 tries per `login_id`. |
| POST | `/v1/auth/logout` | — | Deletes the saved GoBiz session. |

### `pay_url`

If `PAY_URL_TEMPLATE` is set, `pay_url` is that template with `{id}` replaced, plus `?t=<token>`. The token is the first 16 hex characters of `HMAC-SHA256(key = API_KEY, message = bill id)`. Your pay page can recompute it to reject guessed links.

---

## Webhook

When a bill is paid and has a `callback_url`, the gateway sends:

```http
POST <callback_url>
Content-Type: application/json
X-Timestamp: 1764583272
X-Signature: <64 hex characters>

{"id":"evt_SPG-9F3A1C0B7D2E4A61","event":"payment.paid","data":{"id":"SPG-9F3A1C0B7D2E4A61","reference":"ORDER-1001","status":"paid","amount":50137,"base_amount":50000,"unique_code":137,"paid_at":"2026-12-01T10:03:41.000Z","late":false}}
```

- `X-Signature` = hex `HMAC-SHA256(key = WEBHOOK_SECRET, message = "<X-Timestamp>.<raw body>")`.
- Verify against the **raw** body bytes, before any JSON parsing.
- Reject events whose timestamp is more than 300 seconds old.
- Answer any `2xx` to acknowledge. Otherwise it retries with backoff (30 s, 1 min, 2 min ... capped at 30 min), up to 10 times.
- Handle duplicates: use `data.id` to make your handler idempotent.
- Treat the webhook as a hint. For high-value orders, confirm with `GET /v1/invoices/:id` before you deliver.

### Verify the signature

<details open>
<summary><b>Node.js (Express)</b></summary>

```js
const crypto = require('node:crypto');
const express = require('express');
const app = express();

app.post('/webhooks/qris', express.raw({ type: 'application/json' }), (req, res) => {
  const ts = req.get('x-timestamp') || '';
  const sig = req.get('x-signature') || '';
  const expected = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET)
    .update(`${ts}.${req.body.toString('utf8')}`).digest('hex');
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) <= 300;
  const ok = sig.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  if (!fresh || !ok) return res.sendStatus(401);

  const event = JSON.parse(req.body);
  if (event.event === 'payment.paid') {
    // mark order event.data.reference as paid (idempotent on event.data.id)
  }
  res.sendStatus(200);
});
```

</details>

<details>
<summary><b>PHP</b></summary>

```php
<?php
$raw = file_get_contents('php://input');
$ts  = $_SERVER['HTTP_X_TIMESTAMP'] ?? '';
$sig = $_SERVER['HTTP_X_SIGNATURE'] ?? '';
$expected = hash_hmac('sha256', $ts . '.' . $raw, getenv('WEBHOOK_SECRET'));

if (abs(time() - (int)$ts) > 300 || !hash_equals($expected, $sig)) {
    http_response_code(401);
    exit;
}

$event = json_decode($raw, true);
if ($event['event'] === 'payment.paid') {
    // mark order $event['data']['reference'] as paid (idempotent on $event['data']['id'])
}
http_response_code(200);
```

</details>

<details>
<summary><b>Python (Flask)</b></summary>

```python
import hmac, hashlib, os, time, json
from flask import Flask, request, abort

app = Flask(__name__)

@app.post("/webhooks/qris")
def qris_webhook():
    raw = request.get_data()
    ts = request.headers.get("X-Timestamp", "")
    sig = request.headers.get("X-Signature", "")
    expected = hmac.new(os.environ["WEBHOOK_SECRET"].encode(),
                        f"{ts}.".encode() + raw, hashlib.sha256).hexdigest()
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300 or not hmac.compare_digest(expected, sig):
        abort(401)
    event = json.loads(raw)
    if event["event"] == "payment.paid":
        pass  # mark order event["data"]["reference"] as paid (idempotent on event["data"]["id"])
    return "", 200
```

</details>

More languages (Next.js, FastAPI, Go, Laravel notes) are in [`llms-full.txt`](llms-full.txt).

---

## Matching rules

A GoBiz transaction pays a bill only when **all** of these hold:

- Its status is `SETTLEMENT` or `CAPTURE`, and its type is QRIS or GoPay.
- Its amount equals the bill's `amount` exactly (base + unique code).
- Its time is between 1 minute before the bill was created and `expires_at + LATE_GRACE_MIN`. A payment after `expires_at` still settles the bill, with `late: true`.
- That transaction id has not paid any other bill.

Consequences:
- A customer who pays a **different** amount (for example without the unique code) is not matched. Handle these by hand from your GoBiz dashboard.
- A static-QRIS payment from a walk-in customer that happens to equal an open bill's amount can be matched to that bill. The unique code makes this unlikely, not impossible.

---

## Limitations

- **One merchant per provider.** Run a separate instance and data directory for a second merchant on the same provider.
- **GoBiz uses an unofficial API.** If its dashboard changes, login or the transaction feed can break. Watch `last_error` in `/v1/health`.
- **Detection delay** is about the poll interval plus GoBiz's own settlement delay, usually seconds, sometimes longer.
- **Refresh tokens expire.** When they do, `/v1/health` shows `login_required` and new bills return `503` until you log in again.
- **No refunds, no payouts, no multi-currency.** It only confirms incoming QRIS/GoPay payments in rupiah.
- **Localhost only by design.** It has no TLS and no user accounts. Put your own app in front of it. Do not expose port 8787 to the internet.

---

## FAQ

**Do I need a Midtrans / Xendit / other PSP account?**
GoBiz needs your GoPay merchant account and GoBiz login. DANA needs QRIS Acquirer MPM credentials from DANA's Merchant Portal.

**Does it work with QRIS from another bank or e-wallet?**
Use a GoPay merchant's static QRIS with the matching GoBiz session. To receive money in a DANA merchant account, use the DANA QRIS Acquirer integration. [DANA setup](docs/dana.md)

**Can customers pay with any app?**
Yes. Any QRIS-capable bank or e-wallet app can pay the dynamic QRIS.

**Why poll every 6 seconds and not faster?**
Faster polling looks less like a person using the dashboard and raises the risk that GoBiz limits your account. The minimum is 5 seconds.

**What happens on restart?**
Bills, reserved amounts and used transaction ids are in SQLite. Polling and pending webhooks resume.

**Where is the pay page?**
Not included. Render `qris` as a QR in your own app, or point `PAY_URL_TEMPLATE` at your own page.

**Can I run several merchants?**
Run one gateway per merchant, each with its own `DATA_DIR`, `PORT` and `.env`.

---

## Using an AI agent

[`llms-full.txt`](llms-full.txt) is one plain-text file written for AI coding agents and LLMs (Claude, ChatGPT, Cursor, Copilot, Codex...). It contains the full setup, every endpoint, the webhook contract and integration rules, with nothing left to look up.

How to use it:

1. Open `llms-full.txt` and copy all of it (or give the agent https://raw.githubusercontent.com/mrtheo-hub/shinzu-payment-gateway/main/llms-full.txt).
2. Paste it into your agent, then add your request, for example:
   > Using the document above, add QRIS payment to my Laravel checkout. My gateway runs on 127.0.0.1:8787.

---

## Bahasa Indonesia (ringkas)

<details open>
<summary><b>Klik untuk buka / tutup</b></summary>

Untuk merchant GoPay, gateway menambah **kode unik** (Rp1–499) ke tagihan dan mengecek mutasi GoBiz. Untuk merchant DANA, gateway membuat QRIS nominal pas lewat **QRIS Acquirer** dan menerima konfirmasi pembayaran dari DANA. Uang masuk ke akun merchant sesuai provider yang dipilih. [Panduan DANA](docs/dana.md)

**DANA masih dalam pengembangan.** Integrasi QRIS Acquirer tersedia untuk uji coba. Konfirmasi pembayaran live belum terverifikasi dan pengecekan mutasi DANA Bisnis lewat sesi login masih dievaluasi.

Cara pakai singkat:

1. `npm install`, salin `.env.example` jadi `.env`.
2. Isi `API_KEY` dan `WEBHOOK_SECRET` (teks acak minimal 24 karakter), dan `QRIS_STATIC` (scan QR merchant pakai aplikasi pembaca QR, salin teksnya, diawali `000201`).
3. `npm run login`, masukkan nomor HP GoBiz dan kode OTP.
4. `npm start`. Gateway jalan di `127.0.0.1:8787`.
5. Dari aplikasi kamu: `POST /v1/invoices` dengan `{"amount": 50000, "callback_url": "..."}`, tampilkan `qris` sebagai QR, minta pelanggan bayar **persis** `amount`.

**Penting:** API GoBiz yang dipakai **tidak resmi**. GoBiz bisa mengubahnya atau membatasi akun kamu kapan saja. Kamu sendiri yang bertanggung jawab atas akun dan kepatuhan hukumnya. Jangan pernah membagikan atau meng-commit `data/gobiz-session.json` karena isinya token login aktif akun merchant kamu.

Pakai AI agent? Salin seluruh isi [`llms-full.txt`](llms-full.txt) ke agent kamu, lalu tulis permintaanmu.

</details>

---

## Contributing, security, license

- [CONTRIBUTING.md](CONTRIBUTING.md)
- Found a vulnerability? See [SECURITY.md](SECURITY.md). Do not open a public issue.
- [CHANGELOG.md](CHANGELOG.md)
- License: [MIT](LICENSE)

Independent project. Gojek, GoTo, GoPay, GoBiz, and DANA trademarks belong to their owners.
