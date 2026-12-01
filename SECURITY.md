# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report privately through GitHub: open this repository's **Security** tab and choose
**Report a vulnerability** (private vulnerability reporting). Include:

- what the issue is and what an attacker could do with it;
- steps to reproduce, or a proof of concept;
- the version or commit you tested.

Do not include real GoBiz tokens, merchant ids, QRIS strings or customer data in the report.

You should get a first reply within 7 days. We will agree on a fix and a disclosure date with you, and credit you
in the changelog unless you prefer not to be named.

## Scope

In scope: this repository's code, for example authentication bypass, signature or webhook forgery,
a bill marked paid without a matching payment, a transaction paying two bills, token leakage, or injection.

Out of scope:
- GoBiz / GoPay / Gojek systems themselves. Report those to GoTo.
- Deployments that expose the gateway port to the internet, against the documentation.
- Account limits applied by GoBiz.

## Supported versions

Only the latest release gets security fixes.

## Operator checklist

- Keep the gateway on `127.0.0.1` or a private network. It has no TLS.
- Use different random `API_KEY` and `WEBHOOK_SECRET` values, 24+ characters each.
- Treat `data/gobiz-session.json` like a password: file mode 600, never in git or public backups.
- Verify every webhook signature and timestamp.
