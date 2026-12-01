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
      webhook_next_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS invoices_open ON invoices (status, expires_at);
  `);

  const reservedAmounts = db.prepare(
    "SELECT amount FROM invoices WHERE status IN ('pending','expired') AND expires_at + ? > ?"
  );
  const insert = db.prepare(`INSERT INTO invoices
    (id, reference, description, base_amount, unique_code, amount, qris, status, callback_url, idempotency_key, created_at, expires_at)
    VALUES (@id, @reference, @description, @base_amount, @unique_code, @amount, @qris, 'pending', @callback_url, @idempotency_key, @created_at, @expires_at)`);
  const byId = db.prepare('SELECT * FROM invoices WHERE id = ?');
  const byKey = db.prepare('SELECT * FROM invoices WHERE idempotency_key = ?');

  /** Reserve a unique final amount and store the bill. `makeQris(amount)` builds the QRIS string. */
  const create = db.transaction(({ baseAmount, reference, description, callbackUrl, idempotencyKey, expiresInMs, makeQris }) => {
    if (idempotencyKey) {
      const existing = byKey.get(idempotencyKey);
      if (existing) return existing;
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

  const expireStmt = db.prepare("UPDATE invoices SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?");
  const matchableStmt = db.prepare(
    "SELECT * FROM invoices WHERE status IN ('pending','expired') AND expires_at + ? > ? ORDER BY created_at"
  );
  const txUsed = db.prepare('SELECT 1 FROM invoices WHERE tx_id = ?');
  const payStmt = db.prepare(`UPDATE invoices SET status = 'paid', paid_at = ?, tx_id = ?, late = ?
    WHERE id = ? AND status IN ('pending','expired')`);
  const cancelStmt = db.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'pending'");
  const webhookDue = db.prepare(`SELECT * FROM invoices WHERE status = 'paid' AND callback_url IS NOT NULL
    AND webhook_done = 0 AND webhook_attempts < ? AND webhook_next_at <= ? LIMIT 20`);
  const webhookResult = db.prepare(`UPDATE invoices SET webhook_done = ?, webhook_attempts = webhook_attempts + 1,
    webhook_next_at = ? WHERE id = ?`);
  const pendingCount = db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE status = 'pending'");

  return {
    db,
    create,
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
    webhookDue: (maxAttempts, now = Date.now()) => webhookDue.all(maxAttempts, now),
    webhookResult: (id, ok, nextAt) => webhookResult.run(ok ? 1 : 0, nextAt, id),
    pendingCount: () => pendingCount.get().n,
    close: () => db.close()
  };
}

module.exports = { openStore };
