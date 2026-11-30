'use strict';
// Refresh loop, final snapshot scheduling, and registration against the chain.

const { Cycle, readCoin, readCoins, launchTime, isPubkey } = require('./reader');
const { normalizeSettings, phaseOf, HOUR } = require('./contest');
const { tagged } = require('./pricing');

const MAX_TIMER = 2 ** 31 - 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Engine {
  constructor({ db, rpc, quoteConfig, pythMaxAgeSec = 120, refreshSeconds = 120, now = () => Date.now(), log = console, finalRetryDelayMs = 5000 }) {
    this.db = db;
    this.rpc = rpc;
    this.quoteConfig = quoteConfig;
    this.pythMaxAgeSec = pythMaxAgeSec;
    this.refreshSeconds = refreshSeconds;
    this.now = now;
    this.log = log;
    this.finalRetryDelayMs = finalRetryDelayMs;
    this.lock = Promise.resolve();
    this.closeTimer = null;
    this.refreshTimer = null;
    this.scheduledFor = null;
  }

  newCycle() {
    return new Cycle(this.rpc, {
      quoteConfig: this.quoteConfig,
      nowSec: Math.floor(this.now() / 1000),
      pythMaxAgeSec: this.pythMaxAgeSec,
    });
  }

  async settings() {
    return normalizeSettings(await this.db.getSettingsRaw());
  }

  // Serialize refreshes and final readings.
  exclusive(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  // ---------- lifecycle ----------

  async start() {
    await this.checkClose({ boot: true });
    if (this.rpc && this.refreshSeconds > 0) {
      const tick = () => {
        this.refresh().catch((e) => this.log.error('refresh failed:', e.message));
      };
      tick();
      this.refreshTimer = setInterval(tick, this.refreshSeconds * 1000);
      this.refreshTimer.unref?.();
    }
  }

  stop() {
    clearTimeout(this.closeTimer);
    clearInterval(this.refreshTimer);
  }

  // Arms the timer for the close, or takes the final reading now when the
  // close has passed without one (service was down, or the snapshot was discarded).
  async checkClose({ boot = false } = {}) {
    clearTimeout(this.closeTimer);
    this.closeTimer = null;
    this.scheduledFor = null;
    const s = await this.settings();
    if (s.close_at == null || s.final_taken_at != null) return;
    const delay = s.close_at - this.now();
    if (delay <= 0) {
      if (!this.rpc) return;
      this.log.info(`${boot ? 'boot' : 'check'}: close passed ${Math.round(-delay / 1000)}s ago with no final reading, taking it now`);
      await this.takeFinal().catch((e) => this.log.error('final reading failed:', e.message));
      return;
    }
    this.scheduledFor = s.close_at;
    this.closeTimer = setTimeout(() => this.checkClose().catch((e) => this.log.error(e)), Math.min(delay, MAX_TIMER));
    this.closeTimer.unref?.();
  }

  // ---------- reading ----------

  async refresh() {
    return this.exclusive(async () => {
      const entries = (await this.db.listEntries()).filter((e) => e.status !== 'rejected');
      const startedAt = this.now();
      const cycle = this.newCycle();
      const results = await readCoins(cycle, entries.map((e) => e.mint));
      const hour = Math.floor(startedAt / HOUR);
      let ok = 0;
      let failed = 0;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const r = results[i];
        if (r.error) {
          failed++;
          await this.db.updateEntry(e.id, { read_error: r.error.message, read_at: startedAt });
          continue;
        }
        ok++;
        const c = r.coin;
        await this.db.updateEntry(e.id, {
          mcap_usd: c.mcapUsd,
          mcap_quote: c.mcapQuote,
          graduated: c.graduated,
          quote_mint: c.quoteMint,
          quote_symbol: c.quoteSymbol,
          usd_source: c.usdSource,
          read_error: c.usdError ? `USD: ${c.usdError}` : null,
          read_at: startedAt,
        });
        await this.db.upsertPoint(e.id, hour, c.mcapUsd, c.mcapQuote);
      }
      await this.db.setSettings({ last_refresh_at: startedAt });
      return { ok, failed, rpcCalls: cycle.rpcCalls, slot: cycle.slot, at: startedAt };
    });
  }

  async takeFinal() {
    return this.exclusive(async () => {
      const s = await this.settings();
      if (s.final_taken_at != null) return { already: true };
      const startedAt = this.now();
      const lateSeconds = Math.max(0, Math.round((startedAt - s.close_at) / 1000));
      const entries = (await this.db.listEntries()).filter((e) => e.status !== 'rejected');
      const done = new Map();
      let slot = 0;
      // Up to 3 attempts for coins whose read or USD price failed.
      for (let attempt = 0; attempt < 3; attempt++) {
        const todo = entries.filter((e) => !done.has(e.id) || done.get(e.id).retry);
        if (!todo.length) break;
        if (attempt > 0) await sleep(this.finalRetryDelayMs);
        const cycle = this.newCycle();
        const results = await readCoins(cycle, todo.map((e) => e.mint));
        slot = Math.max(slot, cycle.slot);
        todo.forEach((e, i) => {
          const r = results[i];
          const prev = done.get(e.id);
          if (r.error) {
            if (!prev || prev.retry) done.set(e.id, { error: r.error.message, retry: true });
          } else {
            done.set(e.id, { coin: r.coin, slot: cycle.slot, retry: r.coin.mcapUsd == null });
          }
        });
      }
      for (const e of entries) {
        const r = done.get(e.id);
        if (r && r.coin) {
          await this.db.updateEntry(e.id, {
            final_mcap_usd: r.coin.mcapUsd,
            final_mcap_quote: r.coin.mcapQuote,
            final_graduated: r.coin.graduated,
            final_error: r.coin.usdError ? `USD: ${r.coin.usdError}` : null,
            final_at: startedAt,
            final_slot: r.slot,
          });
        } else {
          await this.db.updateEntry(e.id, { final_error: r ? r.error : 'not read', final_at: startedAt });
        }
      }
      await this.db.setSettings({ final_taken_at: startedAt, final_late_seconds: lateSeconds, final_slot: slot });
      this.log.info(`final reading taken for ${entries.length} entries, ${lateSeconds}s after the close, slot ${slot}`);
      return { takenAt: startedAt, lateSeconds, slot, count: entries.length };
    });
  }

  async discardFinal() {
    await this.exclusive(async () => {
      await this.db.clearFinal();
      for (const k of ['final_taken_at', 'final_late_seconds', 'final_slot']) await this.db.deleteSetting(k);
    });
    await this.checkClose();
  }

  // ---------- registration ----------

  async register(input) {
    const s = await this.settings();
    const now = this.now();
    if (s.close_at != null && now >= s.close_at) throw tagged('CLOSED', 'Registration is closed. The contest window has ended.');
    if (s.open_at == null || s.close_at == null) throw tagged('NOT_OPEN', 'Registration opens once the contest window is announced.');
    if (await this.db.getEntryByMint(input.mint)) throw tagged('DUPLICATE', 'This coin is already registered.');
    if (!this.rpc) throw tagged('RPC_DOWN', 'Chain reads are not configured.');

    const cycle = this.newCycle();
    let coin;
    try {
      coin = await readCoin(cycle, input.mint, { withMetadata: true });
    } catch (e) {
      if (['NOT_PUMP', 'NOT_FOUND', 'BAD_ADDRESS'].includes(e.code)) {
        throw tagged('NOT_PUMP', 'This is not a pump.fun coin. Only coins launched on pump.fun can enter.');
      }
      if (e.code === 'LEGACY_RAYDIUM') throw tagged('TOO_EARLY', 'This coin launched before the contest window opened.');
      throw tagged('RPC_DOWN', 'Could not read the coin from chain right now. Please try again in a minute.');
    }
    if (coin.mayhem) throw tagged('MAYHEM', 'Mayhem mode coins are not allowed in this competition.');
    let launch;
    try {
      launch = await launchTime(this.rpc, coin);
    } catch {
      throw tagged('RPC_DOWN', 'Could not read the coin launch time right now. Please try again in a minute.');
    }
    if (launch.time == null) throw tagged('LAUNCH_UNKNOWN', 'Could not determine when this coin launched.');
    if (launch.time * 1000 < s.open_at) throw tagged('TOO_EARLY', 'This coin launched before the contest window opened.');
    if (!launch.exact) throw tagged('LAUNCH_UNKNOWN', 'Could not determine when this coin launched.');

    const entry = await this.db.insertEntry({
      mint: input.mint,
      payout_wallet: input.payout_wallet,
      x_handle: input.x_handle,
      telegram: input.telegram,
      name: coin.name,
      symbol: coin.symbol,
      creator: coin.creator,
      status: s.auto_approve ? 'approved' : 'pending',
      launch_time: launch.time * 1000,
      created_at: now,
      quote_mint: coin.quoteMint,
      quote_symbol: coin.quoteSymbol,
      graduated: coin.graduated,
      mcap_usd: coin.mcapUsd,
      mcap_quote: coin.mcapQuote,
      usd_source: coin.usdSource,
      read_error: coin.usdError ? `USD: ${coin.usdError}` : null,
      read_at: now,
    }).catch((e) => {
      if (/unique|duplicate/i.test(e.message)) throw tagged('DUPLICATE', 'This coin is already registered.');
      throw e;
    });
    await this.db.upsertPoint(entry.id, Math.floor(now / HOUR), coin.mcapUsd, coin.mcapQuote);
    return entry;
  }
}

// ---------- input validation (shared with the API) ----------

function normalizeX(v) {
  if (v == null) return null;
  let s = String(v).trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\/(www\.)?(twitter\.com|x\.com)\//i, '').replace(/[/?#].*$/, '').replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(s) ? s : undefined;
}
function normalizeTelegram(v) {
  if (v == null) return null;
  let s = String(v).trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\/(www\.)?(t\.me|telegram\.me)\//i, '').replace(/[/?#].*$/, '').replace(/^@/, '');
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(s) && !/__/.test(s) && !/_$/.test(s) ? s : undefined;
}

function validateRegistration(body) {
  const errors = {};
  const mint = String(body.mint ?? '').trim();
  const payout = String(body.payout_wallet ?? '').trim();
  if (!isPubkey(mint)) errors.mint = 'Enter a valid Solana coin contract address.';
  if (!isPubkey(payout)) errors.payout_wallet = 'Enter a valid Solana wallet address.';
  else if (payout === mint) errors.payout_wallet = 'The payout wallet cannot be the coin address.';
  const x = normalizeX(body.x_handle);
  const tg = normalizeTelegram(body.telegram);
  if (x === undefined) errors.x_handle = 'X handles are 1 to 15 letters, numbers or underscores.';
  if (tg === undefined) errors.telegram = 'Telegram usernames are 5 to 32 characters: letters, numbers, underscores.';
  if (!x && !tg && x !== undefined && tg !== undefined) errors.contact = 'Add an X handle or a Telegram username.';
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { mint, payout_wallet: payout, x_handle: x, telegram: tg } };
}

module.exports = { Engine, validateRegistration, normalizeX, normalizeTelegram, phaseOf };
