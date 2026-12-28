# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report privately through GitHub: open this repository's **Security** tab and choose
**Report a vulnerability** (private vulnerability reporting). Include:

- what the issue is and what an attacker could do with it;
- steps to reproduce, or a proof of concept;
- the version or commit you tested.

Use synthetic data. Keep GoBiz tokens, DANA private keys, merchant IDs, real QRIS strings, and customer data out of reports.

You should get a first reply within 7 days. We will agree on a fix and a disclosure date with you, and credit you
in the changelog unless you prefer not to be named.

## Scope

In scope: this repository's code, for example authentication bypass, signature or webhook forgery,
a bill marked paid without a matching payment, a transaction paying two bills, token leakage, or injection.

Out of scope:
- GoBiz and GoPay systems or the DANA platform itself. Report those to the respective provider.
- Deployments that expose the gateway port to the internet, against the documentation.
- Account limits applied by GoBiz.

## Supported versions

Only the latest release gets security fixes.

## Operator checklist

- Keep the gateway on `127.0.0.1` or a private network. It has no TLS.
- Use different random `API_KEY` and `WEBHOOK_SECRET` values, 24+ characters each.
- Treat `data/gobiz-session.json` like a password: file mode 600, never in git or public backups.
- Store the DANA private PEM in a protected local file. Use DANA's public key for the matching environment.
- Forward just `POST /v1.0/debit/notify` from your HTTPS reverse proxy. Keep the signed path and body intact, and keep all admin and invoice routes off that public listener.
- Verify every webhook signature and timestamp.
