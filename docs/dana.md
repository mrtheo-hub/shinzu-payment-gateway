# DANA QRIS Acquirer

> **Under development.** This integration is available for testing. Live payment confirmation has yet to be verified end to end.

Use this provider when the merchant receiving the money is onboarded for DANA QRIS Acquirer MPM. DANA generates the QRIS for the exact invoice amount. Customers can scan it with DANA or another supported QRIS app. [DANA QRIS Acquirer overview](https://dashboard.dana.id/api-docs-v2/api/qris-acquirer/overview)

If your customers already pay a GoPay merchant QRIS by scanning it with DANA, keep using the GoBiz provider. The new integration changes which merchant account receives the payment. For the in-app DANA Bisnis product, DANA documents checking incoming payments in Riwayat Transaksi. An app QRIS by itself does not supply the developer credentials required by this provider. [DANA Bisnis QRIS guide](https://www.dana.id/mikrobisnis/qr)

## Configure sandbox

1. Onboard in DANA's Merchant Portal and enable QRIS Acquirer MPM. Get the partner ID, merchant ID, store ID, channel ID, and DANA's sandbox public key.
2. Configure your merchant signing key and register its public key with DANA. Point `DANA_PRIVATE_KEY_PATH` at your private PEM and `DANA_PUBLIC_KEY_PATH` at DANA's public PEM. Keep the private key and `.env` outside version control. [DANA onboarding](https://dashboard.dana.id/api-docs-v2/guide/getting-started/getting-started-onboarding) · [SNAP authentication](https://dashboard.dana.id/api-docs-v2/guide/authentication/authentication-asymmetric)
3. Run `npm ci`, configure `API_KEY` and `WEBHOOK_SECRET`, then add the following to `.env` and run `npm start`.

```dotenv
DANA_ENABLED=true
DANA_ENV=sandbox
DANA_PARTNER_ID=
DANA_MERCHANT_ID=
DANA_STORE_ID=
DANA_CHANNEL_ID=
DANA_PRIVATE_KEY_PATH=./data/dana-merchant-private.pem
DANA_PUBLIC_KEY_PATH=./data/dana-sandbox-public.pem
```

`DANA_ORIGIN` is optional. Set it to the value assigned by your integration if required. For DANA-only operation, leave `QRIS_STATIC` empty. To run both, keep the GoBiz QRIS configured. Existing clients default to GoBiz when both are configured, unless `DEFAULT_PROVIDER=dana` is set.

## Receive Finish Notify

Register an HTTPS URL ending in `/v1.0/debit/notify` in DANA's Merchant Portal. Keep the gateway bound to loopback. Forward just this POST path to it, with the exact path, original JSON body, and DANA headers intact. Set upstream `Host` to localhost. Other gateway routes remain private and require the gateway API key, except liveness.

Example for an existing HTTPS nginx server

```nginx
location = /v1.0/debit/notify {
    limit_except POST { deny all; }
    client_max_body_size 16k;
    proxy_set_header Host 127.0.0.1;
    proxy_pass http://127.0.0.1:8787;
}
```

The gateway verifies the DANA signature and partner header, checks the configured merchant and store when supplied, and matches the invoice reference, IDR amount, and DANA transaction ID before recording final status `00`. A retried notification for a recorded payment gets the same success acknowledgement. The gateway can then send its usual HMAC-signed `payment.paid` event to your app. [DANA Finish Notify](https://dashboard.dana.id/api-docs-v2/api/qris-acquirer/finish-notify)

## Create and check an invoice

Set the caller's `API_KEY` environment variable to the configured gateway key.

```sh
curl http://127.0.0.1:8787/v1/invoices \
  -H "Authorization: Bearer ${API_KEY}" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: sandbox-order-001' \
  -d '{"provider":"dana","amount":10000,"reference":"sandbox-order-001","expires_in":15}'
```

The result includes `provider: "dana"`, `amount: 10000`, `unique_code: 0`, and the DANA-generated `qris`. Use `GET /v1/invoices/:id` to read the locally recorded state. If the webhook is delayed, call `POST /v1/invoices/:id/refresh` from your trusted backend to query DANA and reconcile that invoice. Keep browser polling on the local status route. [Generate QRIS](https://dashboard.dana.id/api-docs-v2/api/qris-acquirer/generate-qris) · [Query Payment](https://dashboard.dana.id/api-docs-v2/api/qris-acquirer/optional-api/query-payment)

The gateway requires an idempotency key for DANA. If Generate returns an error or times out, use the same key and request details. The gateway reuses the original partner reference and expiry. A different amount or other changed request details under that key returns HTTP 409. Keep the SQLite journal between restarts. DANA invoices can expire locally and still be reconciled if DANA confirms a matching late payment.

The gateway's cancel endpoint supports GoBiz invoices. For DANA, let the QR expire or manage cancellation in DANA. This integration covers direct merchant MPM, with no wallet login, CPM, or refund operations.

## Verify before enabling production

Run `npm test` to exercise simulated SDK-free SNAP requests, signed notifications, repeat delivery, status query, and recovery after a timeout. In your DANA sandbox, create an invoice, pay it using DANA's simulator, and confirm that Finish Notify and your app callback both complete. Test a repeated notification and Query Payment during onboarding. After UAT, use production merchant credentials with `DANA_ENV=production` and DANA's production public key. Keep sandbox and production journals separate. [DANA Sandbox Tools](https://dashboard.dana.id/api-docs-v2/guide/getting-started/sandbox-tools)
