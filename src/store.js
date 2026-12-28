'use strict';

const crypto = require('node:crypto');
const Database = require('better-sqlite3');

/**
 * Invoices live in SQLite so a restart never forgets which bank transaction already paid which bill.
 * An amount stays reserved until expires_at + graceMs, so a late payment can only match one bill.
 */
function openStore(file, { graceMs, uniqueMax }) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      reference TEXT,
      description TEXT,
      base_amount INTEGER NOT NULL,
      unique_code INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      qris TEXT NOT NULL,
      status TEXT NOT NULL,
      callback_url TEXT,
      idempotency_key TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      paid_at INTEGER,
      tx_id TEXT UNIQUE,
      late INTEGER NOT NULL DEFAULT 0,
      webhook_done INTEGER NOT NULL DEFAULT 0,
      webhook_attempts INTEGER NOT NULL DEFAULT 0,
      webhook_next_at INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'gobiz',
      provider_reference TEXT
    );
    CREATE INDEX IF NOT EXISTS invoices_open ON invoices (status, expires_at);
  `);
  db.transaction(() => {
    const columns = new Set(db.pragma('table_info(invoices)').map((column) => column.name));
    if (!columns.has('provider')) db.exec("ALTER TABLE invoices ADD COLUMN provider TEXT NOT NULL DEFAULT 'gobiz'");
    if (!columns.has('provider_reference')) db.exec('ALTER TABLE invoices ADD COLUMN provider_reference TEXT');
  }).immediate();

  const reservedAmounts = db.prepare(
    "SELECT amount FROM invoices WHERE provider = 'gobiz' AND status IN ('pending','expired') AND expires_at + ? > ?"
  );
  const insert = db.prepare(`INSERT INTO invoices
    (id, reference, description, base_amount, unique_code, amount, qris, status, callback_url, idempotency_key, created_at, expires_at)
    VALUES (@id, @reference, @description, @base_amount, @unique_code, @amount, @qris, 'pending', @callback_url, @idempotency_key, @created_at, @expires_at)`);
  const byId = db.prepare('SELECT * FROM invoices WHERE id = ?');
  const byKey = db.prepare('SELECT * FROM invoices WHERE idempotency_key = ?');
  const conflict = () => Object.assign(new Error('This idempotency key is already used for different invoice details.'), {
    status: 409, code: 'idempotency_conflict'
  });

  /** Reserve a unique final amount and store the bill. `makeQris(amount)` builds the QRIS string. */
  const create = db.transaction(({ baseAmount, reference, description, callbackUrl, idempotencyKey, expiresInMs, makeQris }) => {
    if (idempotencyKey) {
      const existing = byKey.get(idempotencyKey);
      if (existing?.provider === 'gobiz') return existing;
      if (existing) throw conflict();
    }
    const now = Date.now();
    const taken = new Set(reservedAmounts.all(graceMs, now).map((r) => r.amount));
    const free = [];
    for (let code = 1; code <= uniqueMax; code++) if (!taken.has(baseAmount + code)) free.push(code);
    if (!free.length) throw Object.assign(new Error('All unique codes for this amount are in use. Try again shortly.'), { status: 429, code: 'unique_exhausted' });
    const code = free[crypto.randomInt(free.length)];
    const row = {
      id: 'SPG-' + crypto.randomBytes(8).toString('hex').toUpperCase(),
      reference: reference || null,
      description: description || null,
      base_amount: baseAmount,
      unique_code: code,
      amount: baseAmount + code,
      qris: makeQris(baseAmount + code),
      callback_url: callbackUrl || null,
      idempotency_key: idempotencyKey || null,
      created_at: now,
      expires_at: now + expiresInMs
    };
    insert.run(row);
    return byId.get(row.id);
  });

  const reserveDanaStmt = db.prepare(`INSERT INTO invoices
    (id, reference, description, base_amount, unique_code, amount, qris, status, callback_url, idempotency_key, created_at, expires_at, provider)
    VALUES (@id, @reference, @description, @amount, 0, @amount, '', 'creating', @callbackUrl, @idempotencyKey, @now, @expiresAt, 'dana')`);
  const reserveDana = db.transaction(({ baseAmount, reference, description, callbackUrl, idempotencyKey, expiresInMs }) => {
    const existing = byKey.get(idempotencyKey);
    if (existing) {
      if (existing.provider !== 'dana' || existing.amount !== baseAmount || existing.reference !== reference ||
        existing.description !== description || existing.callback_url !== callbackUrl ||
        existing.expires_at - existing.created_at !== expiresInMs) throw conflict();
      return existing;
    }
    const now = Date.now();
    const id = 'SPG-' + crypto.randomBytes(8).toString('hex').toUpperCase();
    reserveDanaStmt.run({ id, reference, description, amount: baseAmount, callbackUrl, idempotencyKey, now, expiresAt: now + expiresInMs });
    return byId.get(id);
  }).immediate;
  const saveDanaQr = db.prepare(`UPDATE invoices SET qris = ?, provider_reference = COALESCE(provider_reference, ?),
    status = CASE WHEN status = 'creating' THEN 'pending' ELSE status END
    WHERE id = ? AND provider = 'dana' AND qris = ''
    AND (provider_reference IS NULL OR ? IS NULL OR provider_reference = ?)`);
  const expireStmt = db.prepare("UPDATE invoices SET status = 'expired' WHERE status IN ('pending','creating') AND expires_at <= ?");
  const matchableStmt = db.prepare(
    "SELECT * FROM invoices WHERE provider = 'gobiz' AND status IN ('pending','expired') AND expires_at + ? > ? ORDER BY created_at"
  );
  const txUsed = db.prepare('SELECT 1 FROM invoices WHERE tx_id = ?');
  const payStmt = db.prepare(`UPDATE invoices SET status = 'paid', paid_at = ?, tx_id = ?, late = ?
    WHERE id = ? AND provider = 'gobiz' AND status IN ('pending','expired')`);
  const payDanaStmt = db.prepare(`UPDATE invoices SET status = 'paid', paid_at = ?, tx_id = ?, late = ?, provider_reference = ?
    WHERE id = ? AND provider = 'dana' AND status IN ('creating','pending','expired')`);
  const cancelStmt = db.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND provider = 'gobiz' AND status = 'pending'");
  const webhookDue = db.prepare(`SELECT * FROM invoices WHERE status = 'paid' AND callback_url IS NOT NULL
    AND webhook_done = 0 AND webhook_attempts < ? AND webhook_next_at <= ? LIMIT 20`);
  const webhookResult = db.prepare(`UPDATE invoices SET webhook_done = ?, webhook_attempts = webhook_attempts + 1,
    webhook_next_at = ? WHERE id = ?`);
  const pendingCount = db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE status = 'pending'");

  return {
    db,
    create,
    reserveDana,
    saveDanaQr: (id, qr) => {
      saveDanaQr.run(qr.qris, qr.reference, id, qr.reference, qr.reference);
      return byId.get(id);
    },
    get: (id) => byId.get(id),
    cancel: (id) => cancelStmt.run(id).changes > 0,
    expire: (now = Date.now()) => expireStmt.run(now).changes,
    matchable: (now = Date.now()) => matchableStmt.all(graceMs, now),
    /** Marks paid only if the bill is still open and the transaction never paid another bill. */
    markPaid: db.transaction((id, tx) => {
      if (txUsed.get(tx.id)) return false;
      const inv = byId.get(id);
      return payStmt.run(tx.time || Date.now(), tx.id, inv && tx.time > inv.expires_at ? 1 : 0, id).changes > 0;
    }),
    markDanaPaid: db.transaction((id, tx) => {
      const invoice = byId.get(id);
      if (!invoice || invoice.provider !== 'dana' || tx.amount !== invoice.amount ||
        tx.time < invoice.created_at - 60000 || tx.time > Date.now() + 5 * 60000 ||
        (invoice.provider_reference && invoice.provider_reference !== tx.id)) return false;
      const key = 'dana:' + tx.id;
      if (invoice.status === 'paid') return invoice.tx_id === key;
      if (txUsed.get(key)) return false;
      return payDanaStmt.run(tx.time, key, tx.time > invoice.expires_at ? 1 : 0, tx.id, id).changes > 0;
    }).immediate,
    webhookDue: (maxAttempts, now = Date.now()) => webhookDue.all(maxAttempts, now),
    webhookResult: (id, ok, nextAt) => webhookResult.run(ok ? 1 : 0, nextAt, id),
    pendingCount: () => pendingCount.get().n,
    close: () => db.close()
  };
}

module.exports = { openStore };
