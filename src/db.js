'use strict';
// Postgres access. Times are stored as BIGINT unix milliseconds.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS entries (
  id SERIAL PRIMARY KEY,
  mint TEXT NOT NULL UNIQUE,
  payout_wallet TEXT NOT NULL,
  x_handle TEXT,
  telegram TEXT,
  name TEXT,
  symbol TEXT,
  creator TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  launch_time BIGINT,
  created_at BIGINT NOT NULL,
  quote_mint TEXT,
  quote_symbol TEXT,
  graduated BOOLEAN NOT NULL DEFAULT FALSE,
  mcap_usd DOUBLE PRECISION,
  mcap_quote DOUBLE PRECISION,
  usd_source TEXT,
  read_error TEXT,
  read_at BIGINT,
  final_mcap_usd DOUBLE PRECISION,
  final_mcap_quote DOUBLE PRECISION,
  final_graduated BOOLEAN,
  final_error TEXT,
  final_at BIGINT,
  final_slot BIGINT
);
CREATE TABLE IF NOT EXISTS points (
  entry_id INTEGER NOT NULL,
  hour BIGINT NOT NULL,
  mcap_usd DOUBLE PRECISION,
  mcap_quote DOUBLE PRECISION,
  PRIMARY KEY (entry_id, hour)
);
`;

const ENTRY_COLS = [
  'id', 'mint', 'payout_wallet', 'x_handle', 'telegram', 'name', 'symbol', 'creator', 'status',
  'launch_time', 'created_at', 'quote_mint', 'quote_symbol', 'graduated', 'mcap_usd', 'mcap_quote',
  'usd_source', 'read_error', 'read_at', 'final_mcap_usd', 'final_mcap_quote', 'final_graduated',
  'final_error', 'final_at', 'final_slot',
];
const INT_COLS = new Set(['launch_time', 'created_at', 'read_at', 'final_at', 'final_slot']);
const NUM_COLS = new Set(['mcap_usd', 'mcap_quote', 'final_mcap_usd', 'final_mcap_quote']);

function rowToEntry(r) {
  const e = {};
  for (const c of ENTRY_COLS) {
    let v = r[c];
    if (v != null && INT_COLS.has(c)) v = Number(v);
    if (v != null && NUM_COLS.has(c)) v = Number(v);
    e[c] = v === undefined ? null : v;
  }
  return e;
}

class Db {
  constructor(pool) {
    this.pool = pool; // pg.Pool compatible
  }

  async migrate() {
    for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) {
      await this.pool.query(stmt);
    }
  }

  async q(text, params) {
    return this.pool.query(text, params);
  }

  // ----- settings (JSON values) -----
  async getSettingsRaw() {
    const { rows } = await this.q('SELECT key, value FROM settings');
    const out = {};
    for (const r of rows) {
      try {
        out[r.key] = JSON.parse(r.value);
      } catch {
        /* ignore bad row */
      }
    }
    return out;
  }

  async setSettings(obj) {
    for (const [k, v] of Object.entries(obj)) {
      const value = JSON.stringify(v);
      const upd = await this.q('UPDATE settings SET value = $2 WHERE key = $1', [k, value]);
      if (!upd.rowCount) await this.q('INSERT INTO settings (key, value) VALUES ($1, $2)', [k, value]);
    }
  }

  async deleteSetting(key) {
    await this.q('DELETE FROM settings WHERE key = $1', [key]);
  }

  // ----- entries -----
  async insertEntry(e) {
    const { rows } = await this.q(
      `INSERT INTO entries (mint, payout_wallet, x_handle, telegram, name, symbol, creator, status, launch_time,
         created_at, quote_mint, quote_symbol, graduated, mcap_usd, mcap_quote, usd_source, read_error, read_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [
        e.mint, e.payout_wallet, e.x_handle, e.telegram, e.name, e.symbol, e.creator, e.status, e.launch_time,
        e.created_at, e.quote_mint, e.quote_symbol, !!e.graduated, e.mcap_usd, e.mcap_quote, e.usd_source,
        e.read_error, e.read_at,
      ]
    );
    return rowToEntry(rows[0]);
  }

  async getEntry(id) {
    const { rows } = await this.q('SELECT * FROM entries WHERE id = $1', [id]);
    return rows[0] ? rowToEntry(rows[0]) : null;
  }

  async getEntryByMint(mint) {
    const { rows } = await this.q('SELECT * FROM entries WHERE mint = $1', [mint]);
    return rows[0] ? rowToEntry(rows[0]) : null;
  }

  async listEntries() {
    const { rows } = await this.q('SELECT * FROM entries ORDER BY id ASC');
    return rows.map(rowToEntry);
  }

  async updateEntry(id, fields) {
    const keys = Object.keys(fields).filter((k) => ENTRY_COLS.includes(k) && k !== 'id');
    if (!keys.length) return this.getEntry(id);
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
    const { rows } = await this.q(`UPDATE entries SET ${sets} WHERE id = $1 RETURNING *`, [id, ...keys.map((k) => fields[k])]);
    return rows[0] ? rowToEntry(rows[0]) : null;
  }

  async clearFinal() {
    await this.q(
      `UPDATE entries SET final_mcap_usd = NULL, final_mcap_quote = NULL, final_graduated = NULL,
       final_error = NULL, final_at = NULL, final_slot = NULL`
    );
  }

  // ----- hourly points -----
  async upsertPoint(entryId, hour, mcapUsd, mcapQuote) {
    const upd = await this.q('UPDATE points SET mcap_usd = $3, mcap_quote = $4 WHERE entry_id = $1 AND hour = $2', [
      entryId, hour, mcapUsd, mcapQuote,
    ]);
    if (!upd.rowCount) {
      await this.q('INSERT INTO points (entry_id, hour, mcap_usd, mcap_quote) VALUES ($1, $2, $3, $4)', [
        entryId, hour, mcapUsd, mcapQuote,
      ]);
    }
  }

  async pointsSince(sinceHour) {
    const { rows } = await this.q('SELECT entry_id, hour, mcap_usd, mcap_quote FROM points WHERE hour >= $1 ORDER BY hour ASC', [
      sinceHour,
    ]);
    return rows.map((r) => ({
      entry_id: Number(r.entry_id),
      hour: Number(r.hour),
      mcap_usd: r.mcap_usd == null ? null : Number(r.mcap_usd),
      mcap_quote: r.mcap_quote == null ? null : Number(r.mcap_quote),
    }));
  }
}

module.exports = { Db, SCHEMA };
