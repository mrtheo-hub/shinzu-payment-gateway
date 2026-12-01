# Contributing

Thanks for helping. Keep changes small and focused.

## Setup

```bash
npm install
npm test
```

Tests use `node:test` and need no network and no GoBiz account. They must pass before a pull request is merged.

## Guidelines

- One change per pull request. Describe what it fixes and how you tested it.
- Add or update a test when you change behaviour in `src/`.
- No new runtime dependencies unless there is no reasonable way around it.
- Keep the gateway localhost-only and single-merchant. Hosting for other people is out of scope.
- Keep `POLL_MS` defaults conservative. Changes that make the gateway call GoBiz more often need a strong reason.
- Update `README.md`, `llms-full.txt` and `CHANGELOG.md` when you change the API, config or behaviour.

## Never include

- Real `.env` files, `data/`, `gobiz-session.json`, database files.
- Real static QRIS strings, merchant ids, phone numbers, tokens or OTPs, in code, tests, issues or logs.
  Use the synthetic QRIS in `tests/gateway.test.js` as an example.

## GoBiz changes

GoBiz is unofficial and changes without notice. If login or the transaction feed breaks, open an issue with the
error text from `/v1/health` (`last_error`) or the console. Remove any tokens, ids and phone numbers first.

## Security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).
