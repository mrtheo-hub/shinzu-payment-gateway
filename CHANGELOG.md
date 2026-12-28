# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [1.2.0]

### Added

- Official DANA QRIS Acquirer MPM with exact-amount invoices, signed Finish Notify, and on-demand Query Payment.
- Per-invoice provider selection and DANA-only or dual-provider setup.
- Persistent DANA reference across retries, provider-aware payment matching, and SQLite migration for existing GoBiz invoices.

## [1.1.0] - 2026-12-01

### Added
- Browser simulator in `demo/`, live at https://shinzu-payment-gateway-demo.vercel.app. Create a bill, pay it
  as the customer (exact amount, without the unique code, another amount, after expiry) and watch the GoBiz poll,
  the match and the signed webhook. It runs fully in the browser: no account, no network calls, no real money.
- README link to the simulator.

The gateway code is unchanged from 1.0.0.

## [1.0.0] - 2026-12-01

First public release.

### Added
- Static QRIS to dynamic QRIS per bill (EMVCo tag 01 = 12, tag 54 amount, CRC-16/CCITT-FALSE).
- Unique code per bill (Rp1..`UNIQUE_MAX`), reserved until expiry plus grace, so open bills never share an amount.
- GoBiz OTP login (`npm run login` or `POST /v1/auth/*`), automatic token refresh, atomic session file with mode 600.
- Polling of the GoBiz transaction feed only while a bill is open, minimum interval 5 s.
- Matching on exact amount, settled status and time window; one GoBiz transaction can pay only one bill.
- Late payments within `LATE_GRACE_MIN` settle the bill with `late: true`.
- HTTP API: create, read and cancel bills, health, login. Bearer API key, `Idempotency-Key`, Host guard,
  16 KB body cap, rate limits on login routes.
- Signed `payment.paid` webhooks (HMAC-SHA256 over `timestamp.body`) with retry and backoff, optional extra headers.
- Optional `pay_url` with an HMAC token for your own pay page.
- `npm run try` live test, `node:test` suite.
- `llms-full.txt`: a complete plain-text guide for AI coding agents.
