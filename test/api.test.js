'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Db } = require('../src/db');
const { Engine } = require('../src/engine');
const { createApp } = require('../src/app');
const { key, solChain, pgMemPool } = require('./helpers');

const TOKEN = 'test-admin-token-123';
const HOUR = 3600 * 1000;
const OPEN = Date.UTC(2026, 11, 1, 16, 0, 0);
const CLOSE = OPEN + 7 * 24 * HOUR;
const quietLog = { info() {}, error() {}, warn() {} };

// Builds an app on pg-mem with a fake chain and a controllable clock.
async function setup({ now = OPEN + 24 * HOUR, settings = {} } = {}) {
  const clock = { t: now };
  const chain = await solChain({ nowSec: Math.floor(now / 1000) });
  const db = new Db(pgMemPool());
  await db.migrate();
  await db.setSettings({ open_at: OPEN, close_at: CLOSE, split: [], min_mcap_usd: 0, auto_approve: false, ...settings });
  const engine = new Engine({ db, rpc: chain.rpc(), now: () => clock.t, log: quietLog, refreshSeconds: 0, finalRetryDelayMs: 1 });
  const app = createApp({ db, engine, adminToken: TOKEN, registerLimit: { windowMs: 60000, limit: 1000 }, now: () => clock.t });
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* csv */
    }
    return { status: r.status, json, text, headers: r.headers };
  };
  const admin = (method, path, body) => req(method, path, body, { 'x-admin-token': TOKEN });

  // Adds a pump coin launched at launchMs with a given SOL market cap.
  let slot = 1000;
  async function coin(label, { launchMs = OPEN + HOUR, mcapSol = 30, name = label, symbol = label.toUpperCase().slice(0, 6) } = {}) {
    const mint = key('coin:' + label);
    chain.addMint(mint, { name, symbol });
    slot++;
    chain.blockTimes.set(slot, Math.floor(launchMs / 1000));
    // mcap (SOL) = vqr * supply / vtr with supply 1e15 raw: pick vtr = 1e15, vqr = mcap in lamports
    await chain.addCurve(mint, { virtual_token_reserves: 1_000_000_000_000_000n, virtual_quote_reserves: BigInt(Math.round(mcapSol * 1e9)), created_at_slot: BigInt(slot) });
    return mint;
  }
  const register = (mint, extra = {}) => req('POST', '/api/register', { mint, payout_wallet: key('payout:' + mint), x_handle: 'dev_' + mint.slice(0, 5), ...extra });

  // Moves the clock and keeps the Pyth feeds fresh at the new time.
  async function tickTo(t) {
    clock.t = t;
    const C = require('../src/constants');
    await chain.addPyth(C.PYTH_FEEDS.SOL, { price: 150, publishTime: Math.floor(t / 1000) - 5 });
  }

  return { clock, chain, db, engine, req, admin, coin, register, tickTo, close: () => new Promise((r) => server.close(r)) };
}

test('registration validation errors', async (t) => {
  const s = await setup();
  t.after(s.close);
  let r = await s.req('POST', '/api/register', { mint: 'abc', payout_wallet: 'xyz', x_handle: 'ok' });
  assert.equal(r.status, 400);
  assert.ok(r.json.fields.mint);
  assert.ok(r.json.fields.payout_wallet);

  const mint = await s.coin('val');
  r = await s.req('POST', '/api/register', { mint, payout_wallet: key('w') });
  assert.equal(r.status, 400);
  assert.ok(r.json.fields.contact, 'needs X or Telegram');

  r = await s.req('POST', '/api/register', { mint, payout_wallet: key('w'), x_handle: 'this handle has spaces' });
  assert.equal(r.status, 400);
  assert.ok(r.json.fields.x_handle);

  r = await s.req('POST', '/api/register', { mint, payout_wallet: key('w'), telegram: 'abc' });
  assert.equal(r.status, 400);
  assert.ok(r.json.fields.telegram);

  r = await s.req('POST', '/api/register', { mint, payout_wallet: mint, x_handle: 'ok' });
  assert.equal(r.status, 400);
  assert.ok(r.json.fields.payout_wallet);

  // Telegram alone is enough, URL forms are normalized
  r = await s.req('POST', '/api/register', { mint, payout_wallet: key('w'), telegram: 'https://t.me/good_name' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const e = await s.db.getEntryByMint(mint);
  assert.equal(e.telegram, 'good_name');
  assert.equal(e.x_handle, null);
});

test('non pump coin is refused', async (t) => {
  const s = await setup();
  t.after(s.close);
  const plain = key('plain-mint');
  s.chain.addMint(plain);
  const r = await s.register(plain);
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'NOT_PUMP');
});

test('mayhem mode coins are refused', async (t) => {
  const s = await setup();
  t.after(s.close);
  const mint = await s.coin('mayhem');
  await s.chain.addCurve(mint, { is_mayhem_mode: true, created_at_slot: 999n });
  s.chain.blockTimes.set(999, Math.floor((OPEN + HOUR) / 1000));
  const r = await s.register(mint);
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'MAYHEM');
  assert.equal(await s.db.getEntryByMint(mint), null);
});

test('duplicate registration is rejected', async (t) => {
  const s = await setup();
  t.after(s.close);
  const mint = await s.coin('dup');
  assert.equal((await s.register(mint)).status, 201);
  const r = await s.register(mint, { payout_wallet: key('someone-else') });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'DUPLICATE');
});

test('coin launched before the window opened is refused', async (t) => {
  const s = await setup();
  t.after(s.close);
  const mint = await s.coin('early', { launchMs: OPEN - 60 * 1000 });
  const r = await s.register(mint);
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'TOO_EARLY');

  // Legacy curve without created_at_slot: falls back to signature history.
  const legacy = key('coin:legacy');
  s.chain.addMint(legacy);
  const curve = await s.chain.addCurve(legacy, {}, { truncateAfter: 'creator' });
  s.chain.signatures.set(curve, [{ signature: 'b', blockTime: Math.floor((OPEN - 86400000) / 1000) }]);
  const r2 = await s.register(legacy);
  assert.equal(r2.status, 400);
  assert.equal(r2.json.code, 'TOO_EARLY');
});

test('registration after the close is refused', async (t) => {
  const s = await setup({ now: CLOSE + 1000 });
  t.after(s.close);
  const mint = await s.coin('late');
  const r = await s.register(mint);
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'CLOSED');
});

test('honeypot submissions are silently dropped', async (t) => {
  const s = await setup();
  t.after(s.close);
  const mint = await s.coin('bot');
  const r = await s.register(mint, { website: 'http://spam.example' });
  assert.equal(r.status, 201);
  assert.equal(await s.db.getEntryByMint(mint), null);
});

test('entries start pending, appear after approval, payout wallet never public', async (t) => {
  const s = await setup();
  t.after(s.close);
  const mint = await s.coin('pend', { name: 'Pending Coin', symbol: 'PEND' });
  const reg = await s.register(mint);
  assert.equal(reg.status, 201);
  assert.equal(reg.json.status, 'pending');
  assert.equal(reg.json.symbol, 'PEND');

  let st = (await s.req('GET', '/api/state')).json;
  assert.equal(st.entries.length, 0);
  assert.equal(st.ineligible.length, 1);
  assert.equal(st.ineligible[0].reason, 'Awaiting review');
  assert.equal(st.counts.pending, 1);
  assert.equal(st.phase, 'live');

  const id = reg.json.id;
  const up = await s.admin('POST', `/api/admin/entries/${id}`, { status: 'approved' });
  assert.equal(up.status, 200);
  st = (await s.req('GET', '/api/state')).json;
  assert.equal(st.entries.length, 1);
  assert.equal(st.entries[0].rank, 1);
  assert.equal(st.entries[0].name, 'Pending Coin');
  assert.equal(st.entries[0].graduated, false);

  const raw = JSON.stringify(st);
  assert.ok(!raw.includes(key('payout:' + mint)), 'payout wallet leaked');
  assert.ok(!/payout_wallet|payoutWallet/.test(raw), 'payout field leaked');

  // admin can edit name and ticker, and return to pending
  await s.admin('POST', `/api/admin/entries/${id}`, { name: 'Renamed', symbol: 'RNM' });
  await s.admin('POST', `/api/admin/entries/${id}`, { status: 'pending' });
  const e = await s.db.getEntry(id);
  assert.equal(e.name, 'Renamed');
  assert.equal(e.status, 'pending');
});

test('auto approve setting approves new entries', async (t) => {
  const s = await setup({ settings: { auto_approve: true } });
  t.after(s.close);
  const r = await s.register(await s.coin('auto'));
  assert.equal(r.json.status, 'approved');
});

test('ranking with a prize split and minimum market cap, then the final snapshot', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.admin('POST', '/api/admin/settings', { split: '60, 40', min_mcap_usd: 5000, auto_approve: true });
  const a = await s.coin('alpha', { mcapSol: 100 }); // $15,000
  const b = await s.coin('bravo', { mcapSol: 200 }); // $30,000
  const c = await s.coin('charlie', { mcapSol: 50 }); // $7,500
  const d = await s.coin('delta', { mcapSol: 20 }); // $3,000, below minimum
  for (const m of [a, b, c, d]) assert.equal((await s.register(m)).status, 201);

  let st = (await s.req('GET', '/api/state')).json;
  assert.deepEqual(st.entries.map((e) => e.symbol), ['BRAVO', 'ALPHA', 'CHARLI']);
  assert.deepEqual(st.entries.map((e) => e.share), [60, 40, null]);
  assert.equal(st.ineligible.length, 1);
  assert.match(st.ineligible[0].reason, /Below the minimum/);
  assert.equal(Math.round(st.entries[0].mcapUsd), 30000);

  // Market moves after the close must not change final ranks.
  await s.tickTo(CLOSE + 42 * 1000); // service comes back 42s late
  await s.engine.checkClose({ boot: true });
  await s.chain.addCurve(c, { virtual_token_reserves: 1_000_000_000_000_000n, virtual_quote_reserves: 999_000_000_000n });
  await s.engine.refresh();
  st = (await s.req('GET', '/api/state')).json;
  assert.equal(st.phase, 'closed');
  assert.ok(st.final);
  assert.deepEqual(st.entries.map((e) => e.symbol), ['BRAVO', 'ALPHA', 'CHARLI']);

  const adm = (await s.admin('GET', '/api/admin/entries')).json;
  assert.equal(adm.snapshot.lateSeconds, 42);
  assert.ok(adm.entries.every((e) => e.payout_wallet));

  // Discarding the final with the close in the past retakes it right away from current values.
  await s.admin('POST', '/api/admin/reopen');
  st = (await s.req('GET', '/api/state')).json;
  assert.equal(st.entries[0].symbol, 'CHARLI');
});

test('final reading fires on the close timer', async (t) => {
  const s = await setup({ now: CLOSE - 50 });
  t.after(s.close);
  await s.admin('POST', '/api/admin/settings', { auto_approve: true });
  await s.register(await s.coin('timer', { mcapSol: 40 }));
  await s.tickTo(CLOSE); // timer callback sees the close reached
  await s.engine.checkClose();
  await new Promise((r) => setTimeout(r, 120));
  await s.engine.lock;
  const adm = (await s.admin('GET', '/api/admin/entries')).json;
  assert.ok(adm.snapshot.takenAt);
  assert.equal(adm.snapshot.lateSeconds, 0);
  assert.ok(adm.entries[0].final_mcap_usd > 0);
});

test('CSV export has ranks, shares, payout wallets and escapes formulas', async (t) => {
  const s = await setup();
  t.after(s.close);
  await s.admin('POST', '/api/admin/settings', { split: [70, 30], auto_approve: true });
  const a = await s.coin('csva', { mcapSol: 300, name: '=HYPERLINK("x")', symbol: 'EVIL' });
  const b = await s.coin('csvb', { mcapSol: 100, name: 'Plain, Coin', symbol: 'PLN' });
  await s.register(a);
  await s.register(b, { telegram: 'plain_tg' });
  const r = await s.admin('GET', '/api/admin/export.csv');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  const lines = r.text.trim().split('\r\n');
  assert.equal(lines[0], 'rank,share_pct,coin_name,ticker,mint,payout_wallet,x_handle,telegram,market_cap_usd,market_cap_quote,quote,graduated,source,note');
  assert.ok(lines[1].startsWith('1,70,"\'=HYPERLINK(""x"")",EVIL,' + a + ',' + key('payout:' + a)));
  assert.ok(lines[2].startsWith('2,30,"Plain, Coin",PLN,' + b));
  assert.ok(lines[2].includes(',plain_tg,'));
  assert.ok(lines[1].includes(',45000.00,'));
});

test('admin auth: missing or wrong token is rejected', async (t) => {
  const s = await setup();
  t.after(s.close);
  for (const p of ['/api/admin/entries', '/api/admin/export.csv']) {
    assert.equal((await s.req('GET', p)).status, 401);
    assert.equal((await s.req('GET', p, undefined, { 'x-admin-token': 'wrong' })).status, 401);
    assert.equal((await s.req('GET', p, undefined, { 'x-admin-token': TOKEN + 'x' })).status, 401);
  }
  assert.equal((await s.req('POST', '/api/admin/settings', { name: 'Hacked' })).status, 401);
  assert.equal((await s.req('POST', '/api/admin/reopen')).status, 401);
  assert.equal((await s.admin('GET', '/api/admin/entries')).status, 200);
});

test('settings validation and defaults', async (t) => {
  const s = await setup();
  t.after(s.close);
  let r = await s.admin('POST', '/api/admin/settings', { split: [60, 50] });
  assert.equal(r.status, 400);
  r = await s.admin('POST', '/api/admin/settings', { open_at: new Date(CLOSE + 1000).toISOString() });
  assert.equal(r.status, 400);
  r = await s.admin('POST', '/api/admin/settings', { name: 'Souvenir Sprint', rules: 'One\nTwo' });
  assert.equal(r.status, 200);
  const st = (await s.req('GET', '/api/state')).json;
  assert.equal(st.contest.name, 'Souvenir Sprint');
  assert.equal(st.contest.rules, 'One\nTwo');
  assert.deepEqual(st.contest.split, []);
});

test('healthz', async (t) => {
  const s = await setup();
  t.after(s.close);
  const r = await s.req('GET', '/healthz');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});
