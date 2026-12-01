'use strict';

const { loadConfig } = require('./src/config');
const { Gobiz } = require('./src/gobiz');
const { openStore } = require('./src/store');
const { createPoller } = require('./src/poller');
const { createServer } = require('./src/server');
const { version } = require('./package.json');

const log = (msg) => console.log(`[spg ${new Date().toISOString()}] ${msg}`);

const cfg = loadConfig();
const gobiz = new Gobiz({ sessionFile: cfg.sessionFile, appVersion: cfg.appVersion, amountDivisor: cfg.amountDivisor, log });
const store = openStore(cfg.dbFile, { graceMs: cfg.graceMs, uniqueMax: cfg.uniqueMax });
const poller = createPoller({ store, gobiz, graceMs: cfg.graceMs, intervalMs: cfg.pollMs, webhookSecret: cfg.webhookSecret, callbackHeaders: cfg.callbackHeaders, log });
const server = createServer({ store, gobiz, poller, apiKey: cfg.apiKey, staticQris: cfg.staticQris, payUrlTemplate: cfg.payUrlTemplate, version });

server.listen(cfg.port, cfg.host, () => {
  log(`QRIS gateway ${version} listening on http://${cfg.host}:${cfg.port} | GoBiz: ${gobiz.loggedIn ? 'logged in' : 'NOT LOGGED IN (run: npm run login)'}`);
  poller.start();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    poller.stop();
    server.close(() => { store.close(); process.exit(0); });
  });
}
