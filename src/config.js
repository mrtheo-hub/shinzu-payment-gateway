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

function danaConfig(env) {
  if (env.DANA_ENABLED && !['true', 'false'].includes(env.DANA_ENABLED)) {
    throw new Error('DANA_ENABLED must be true or false.');
  }
  if (env.DANA_ENABLED !== 'true') return null;
  const fields = {
    DANA_MERCHANT_ID: 64,
    DANA_STORE_ID: 64,
    DANA_PARTNER_ID: 36,
    DANA_CHANNEL_ID: 5
  };
  for (const [key, max] of Object.entries(fields)) {
    if (!env[key] || env[key].length > max || /[^\x21-\x7e]/.test(env[key])) throw new Error(`Invalid or missing ${key}.`);
  }
  const keyFile = (key) => {
    if (!env[key]) throw new Error(`Missing in .env: ${key}`);
    try { return fs.readFileSync(path.resolve(root, env[key]), 'utf8'); }
    catch { throw new Error(`Cannot read key file configured by ${key}.`); }
  };
  return {
    environment: env.DANA_ENV || 'sandbox',
    merchantId: env.DANA_MERCHANT_ID,
    storeId: env.DANA_STORE_ID,
    partnerId: env.DANA_PARTNER_ID,
    channelId: env.DANA_CHANNEL_ID,
    privateKey: keyFile('DANA_PRIVATE_KEY_PATH'),
    publicKey: keyFile('DANA_PUBLIC_KEY_PATH'),
    origin: env.DANA_ORIGIN || ''
  };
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
    const missing = ['API_KEY', 'WEBHOOK_SECRET'].filter((k) => !env[k]);
    if (missing.length) throw new Error(`Missing in .env: ${missing.join(', ')}`);
    if (cfg.apiKey.length < 24 || cfg.webhookSecret.length < 24) throw new Error('API_KEY and WEBHOOK_SECRET must each be at least 24 random characters.');
    if (cfg.staticQris) assertValid(cfg.staticQris);
    cfg.dana = danaConfig(env);
    cfg.defaultProvider = env.DEFAULT_PROVIDER || (cfg.staticQris ? 'gobiz' : 'dana');
    if (!(cfg.defaultProvider === 'gobiz' && cfg.staticQris) && !(cfg.defaultProvider === 'dana' && cfg.dana)) {
      throw new Error('DEFAULT_PROVIDER must be an enabled provider. Set QRIS_STATIC for GoBiz, or configure DANA_ENABLED=true.');
    }
  }
  return cfg;
}

module.exports = { loadConfig, parseHeaders };
