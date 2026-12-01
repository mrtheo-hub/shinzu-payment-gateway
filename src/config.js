'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { assertValid } = require('./qris');

const root = path.join(__dirname, '..');

/** CALLBACK_HEADERS_JSON: extra headers on every webhook POST, e.g. {"x-proxy-secret":"..."}. */
function parseHeaders(text) {
  if (!text) return {};
  let value;
  try { value = JSON.parse(text); } catch { value = null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((v) => typeof v !== 'string')) {
    throw new Error('CALLBACK_HEADERS_JSON must be a JSON object of strings, e.g. {"x-header":"value"}.');
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.toLowerCase(), v]));
}

function loadConfig({ requireServer = true } = {}) {
  try { process.loadEnvFile(path.join(root, '.env')); } catch {}
  const env = process.env;
  const dataDir = path.resolve(root, env.DATA_DIR || 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const cfg = {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8787),
    apiKey: env.API_KEY || '',
    webhookSecret: env.WEBHOOK_SECRET || '',
    staticQris: env.QRIS_STATIC || '',
    pollMs: Math.max(5000, Number(env.POLL_MS || 6000)),
    graceMs: Math.max(0, Number(env.LATE_GRACE_MIN || 30)) * 60 * 1000,
    uniqueMax: Math.min(999, Math.max(50, Number(env.UNIQUE_MAX || 499))),
    amountDivisor: Number(env.GOBIZ_AMOUNT_DIVISOR || 100),
    appVersion: env.GOBIZ_APP_VERSION || '',
    payUrlTemplate: env.PAY_URL_TEMPLATE || '',
    callbackHeaders: parseHeaders(env.CALLBACK_HEADERS_JSON),
    dbFile: path.join(dataDir, 'gateway.db'),
    sessionFile: path.join(dataDir, 'gobiz-session.json')
  };

  if (requireServer) {
    const missing = ['API_KEY', 'WEBHOOK_SECRET', 'QRIS_STATIC'].filter((k) => !env[k]);
    if (missing.length) throw new Error(`Missing in .env: ${missing.join(', ')}`);
    if (cfg.apiKey.length < 24 || cfg.webhookSecret.length < 24) throw new Error('API_KEY and WEBHOOK_SECRET must each be at least 24 random characters.');
    assertValid(cfg.staticQris);
  }
  return cfg;
}

module.exports = { loadConfig, parseHeaders };
