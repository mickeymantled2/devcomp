'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pump, amm } = require('../src/idl');
const C = require('../src/constants');
const R = require('../src/reader');
const { curveMarketCap, poolMarketCap, ratio } = require('../src/pricing');
const { key, FakeChain, solChain } = require('./helpers');

const NOW = 1_800_000_000;
const cycle = (chain, opts = {}) => new R.Cycle(chain.rpc(), { nowSec: NOW, pythMaxAgeSec: 60, ...opts });
const close = (a, b, rel = 1e-9) => assert.ok(Math.abs(a - b) <= Math.abs(b) * rel, `${a} != ${b}`);

test('IDL layout matches the documented account sizes', () => {
  // docs/BLOCK0_TAX.md: BondingCurve is now 206 bytes, created_at_slot at 166..174
  assert.equal(pump.accountSize('BondingCurve'), 206);
  const buf = pump.encodeAccount('BondingCurve', { created_at_slot: 0x0102030405060708n });
  assert.equal(buf.readBigUInt64LE(166), 0x0102030405060708n);
  assert.equal(amm.accountSize('Pool'), 287);
});

test('ratio keeps precision on large values', () => {
  close(ratio(10n ** 30n, 3n), 3.333333333333333e29);
  close(ratio(-7n, 2n), -3.5);
});

test('curve coin: market cap from virtual reserves and mint supply', async () => {
  const chain = await solChain();
  const mint = key('curve-coin');
  chain.addMint(mint, { name: 'Curve Coin', symbol: 'CURVE' });
  const vqr = 45_000_000_000n; // 45 SOL
  const vtr = 700_000_000_000_000n;
  await chain.addCurve(mint, { virtual_quote_reserves: vqr, virtual_token_reserves: vtr, created_at_slot: 123n });
  const c = await R.readCoin(cycle(chain), mint, { withMetadata: true });
  const expectedSol = (45 * 1e15) / 700e12; // vqr * supply / vtr, in SOL
  close(c.mcapQuote, expectedSol);
  close(c.mcapUsd, expectedSol * 150);
  close(c.priceUsd * 1e9, c.mcapUsd); // supply is 1e9 whole tokens
  assert.equal(c.graduated, false);
  assert.equal(c.quoteSymbol, 'SOL');
  assert.equal(c.name, 'Curve Coin');
  assert.equal(c.symbol, 'CURVE');
  assert.equal(c.createdAtSlot, 123);
  assert.deepEqual(c.legacyMissing, []);
});

test('graduated coin with negative virtual quote reserves', async () => {
  const chain = await solChain();
  const mint = key('grad-coin');
  chain.addMint(mint);
  await chain.addCurve(mint, { complete: true, real_token_reserves: 0n });
  const pool = await chain.addPool(mint, C.WSOL_MINT, {
    baseBalance: 200_000_000_000_000n, // 200M tokens
    quoteBalance: 110_000_000_000n, // 110 SOL in the vault
    virtualQuoteReserves: -30_000_000n, // -0.03 SOL of fees waiting
  });
  const c = await R.readCoin(cycle(chain), mint);
  assert.equal(c.graduated, true);
  assert.equal(c.pool, pool);
  const price = (110 - 0.03) / 200e6; // SOL per token
  close(c.priceQuote, price);
  close(c.mcapQuote, price * 1e9);
  close(c.mcapUsd, price * 1e9 * 150);
});

test('i128 decoding keeps the sign', () => {
  const buf = amm.encodeAccount('Pool', { virtual_quote_reserves: -123456789012345678901234567n });
  const { value } = amm.decodeAccount('Pool', buf);
  assert.equal(value.virtual_quote_reserves, -123456789012345678901234567n);
});

test('poolMarketCap clamps an impossible negative effective reserve to zero', () => {
  const r = poolMarketCap({ poolQuoteBalance: 5n, virtualQuoteReserves: -10n, poolBaseBalance: 1n, supply: 1n, baseDecimals: 6, quoteDecimals: 9 });
  assert.equal(r.mcapQuote, 0);
});

test('coin quoted in another pump coin is priced through that coin', async () => {
  const chain = await solChain();
  const q = key('quote-pump-coin');
  chain.addMint(q, { name: 'Quote Coin', symbol: 'QC' });
  await chain.addCurve(q, { virtual_quote_reserves: 60_000_000_000n, virtual_token_reserves: 600_000_000_000_000n });
  const qPriceUsd = (60 / 600e6) * 150; // SOL per QC * USD per SOL

  const coin = key('nested-coin');
  chain.addMint(coin);
  await chain.addCurve(coin, {
    quote_mint: q,
    depth: 1,
    virtual_quote_reserves: 2_000_000_000_000_000n, // 2B QC (6 decimals)
    virtual_token_reserves: 1_000_000_000_000_000n,
  });
  const cy = cycle(chain);
  const c = await R.readCoin(cy, coin);
  assert.equal(c.quoteMint, q);
  assert.equal(c.quoteSymbol, 'QC');
  close(c.mcapQuote, 2e9); // 2B QC * 1B supply / 1B vtr
  close(c.mcapUsd, 2e9 * qPriceUsd);
  assert.match(c.usdSource, /^via /);
});

test('shared quote coin and price feed are fetched once per cycle', async () => {
  const chain = await solChain();
  const q = key('shared-quote');
  chain.addMint(q);
  await chain.addCurve(q, {});
  const mints = [];
  for (let i = 0; i < 5; i++) {
    const m = key('child-' + i);
    chain.addMint(m);
    await chain.addCurve(m, { quote_mint: q, depth: 1 });
    mints.push(m);
  }
  const cy = cycle(chain);
  const res = await R.readCoins(cy, mints);
  assert.ok(res.every((r) => r.coin && r.coin.mcapUsd > 0));
  const fetched = chain.calls.filter((c) => c[0] === 'getMultipleAccounts');
  assert.ok(fetched.length <= 4, `expected batched reads, got ${fetched.length} calls`);
  const total = fetched.reduce((n, c) => n + c[1], 0);
  // 5 mints + 5 curves + quote mint + quote curve + SOL feed, each once
  assert.equal(total, 13);
});

test('quote chain loops stop at the depth limit', async () => {
  const chain = await solChain();
  const a = key('loop-a');
  const b = key('loop-b');
  chain.addMint(a);
  chain.addMint(b);
  await chain.addCurve(a, { quote_mint: b });
  await chain.addCurve(b, { quote_mint: a });
  const c = await R.readCoin(cycle(chain), a);
  assert.equal(c.mcapUsd, null);
  assert.ok(c.mcapQuote > 0);
  assert.match(c.usdError, /no USD price|deeper than the limit/);
});

test('non pump address is refused', async () => {
  const chain = await solChain();
  const plainMint = key('plain-spl-mint');
  chain.addMint(plainMint, { program: C.TOKEN_PROGRAM_ID });
  await assert.rejects(R.readCoin(cycle(chain), plainMint), { code: 'NOT_PUMP' });
  await assert.rejects(R.readCoin(cycle(chain), key('nothing-here')), { code: 'NOT_FOUND' });
  // A wallet (system owned) is not a mint
  const wallet = key('wallet');
  chain.set(wallet, { owner: '11111111111111111111111111111111', lamports: 1, data: ['', 'base64'] });
  await assert.rejects(R.readCoin(cycle(chain), wallet), { code: 'NOT_PUMP' });
  // A curve PDA owned by someone else does not count
  const fake = key('fake-curve-coin');
  chain.addMint(fake);
  const addr = await R.bondingCurvePda(fake);
  chain.set(addr, chain.rawAccount(key('other-program'), pump.encodeAccount('BondingCurve', {})));
  await assert.rejects(R.readCoin(cycle(chain), fake), { code: 'NOT_PUMP' });
  await assert.rejects(R.readCoin(cycle(chain), 'not-an-address'), { code: 'BAD_ADDRESS' });
});

test('coins that graduated to Raydium before PumpSwap are reported clearly', async () => {
  const chain = await solChain();
  const mint = key('raydium-era');
  chain.addMint(mint, { program: C.TOKEN_PROGRAM_ID });
  await chain.addCurve(mint, { complete: true, virtual_token_reserves: 0n, virtual_quote_reserves: 0n }, { truncateAfter: 'complete' });
  await assert.rejects(R.readCoin(cycle(chain), mint), { code: 'LEGACY_RAYDIUM' });
});

test('short legacy accounts: missing fields read as zero', async () => {
  const chain = await solChain();
  const mint = key('legacy-coin');
  chain.addMint(mint, { program: C.TOKEN_PROGRAM_ID });
  // Original 2024 layout: reserves, supply, complete. 49 bytes total.
  await chain.addCurve(mint, { virtual_quote_reserves: 40_000_000_000n, virtual_token_reserves: 800_000_000_000_000n }, { truncateAfter: 'complete' });
  const c = await R.readCoin(cycle(chain), mint);
  assert.equal(c.quoteSymbol, 'SOL');
  assert.equal(c.createdAtSlot, 0);
  assert.ok(c.legacyMissing.includes('quote_mint'));
  assert.ok(c.legacyMissing.includes('created_at_slot'));
  close(c.mcapQuote, 40 * 1e15 / 800e12);

  // Graduated with a pool written before virtual_quote_reserves existed.
  const g = key('legacy-grad');
  chain.addMint(g, { program: C.TOKEN_PROGRAM_ID });
  await chain.addCurve(g, { complete: true }, { truncateAfter: 'creator' });
  await chain.addPool(g, C.WSOL_MINT, { baseBalance: 100_000_000_000_000n, quoteBalance: 90_000_000_000n, truncateAfter: 'coin_creator' });
  const gc = await R.readCoin(cycle(chain), g);
  assert.equal(gc.graduated, true);
  assert.ok(gc.legacyMissing.includes('virtual_quote_reserves'));
  close(gc.priceQuote, 90 / 100e6);
});

test('stale price feed: quote market cap kept, no USD', async () => {
  const chain = new FakeChain();
  await chain.addPyth(C.PYTH_FEEDS.SOL, { price: 150, publishTime: NOW - 600 });
  const mint = key('stale-coin');
  chain.addMint(mint);
  await chain.addCurve(mint, {});
  const c = await R.readCoin(cycle(chain), mint);
  assert.ok(c.mcapQuote > 0);
  assert.equal(c.mcapUsd, null);
  assert.equal(c.priceUsd, null);
  assert.match(c.usdError, /old/);
});

test('price feed with the wrong feed id or partial verification is rejected', async () => {
  const chain = new FakeChain();
  await chain.addPyth(C.PYTH_FEEDS.SOL, { price: 150, publishTime: NOW, writtenFeedId: C.PYTH_FEEDS.BTC });
  const mint = key('mismatch-coin');
  chain.addMint(mint);
  await chain.addCurve(mint, {});
  const c = await R.readCoin(cycle(chain), mint);
  assert.equal(c.mcapUsd, null);
  assert.match(c.usdError, /does not match/);

  const chain2 = new FakeChain();
  await chain2.addPyth(C.PYTH_FEEDS.SOL, { price: 150, publishTime: NOW, full: false });
  chain2.addMint(mint);
  await chain2.addCurve(mint, {});
  const c2 = await R.readCoin(cycle(chain2), mint);
  assert.equal(c2.mcapUsd, null);
  assert.match(c2.usdError, /partially verified/);
});

test('USDC quoted coin counts USDC as 1 USD; BTC via env config uses the BTC feed', async () => {
  const chain = await solChain();
  chain.addMint(C.USDC_MINT, { decimals: 6, program: C.TOKEN_PROGRAM_ID });
  const m = key('usdc-coin');
  chain.addMint(m);
  await chain.addCurve(m, { quote_mint: C.USDC_MINT, virtual_quote_reserves: 5_000_000_000n, virtual_token_reserves: 1_000_000_000_000_000n });
  const c = await R.readCoin(cycle(chain), m);
  close(c.mcapUsd, 5000);

  const wbtc = key('wbtc-mint');
  chain.addMint(wbtc, { decimals: 8, program: C.TOKEN_PROGRAM_ID });
  const b = key('btc-coin');
  chain.addMint(b);
  await chain.addCurve(b, { quote_mint: wbtc, virtual_quote_reserves: 10_000_000n, virtual_token_reserves: 1_000_000_000_000_000n });
  const qc = R.parseQuoteMints(JSON.stringify({ [wbtc]: { pyth: 'BTC', symbol: 'wBTC' } }));
  const bc = await R.readCoin(cycle(chain, { quoteConfig: qc }), b);
  assert.equal(bc.quoteSymbol, 'wBTC');
  close(bc.mcapUsd, 0.1 * 100000);
});

test('QUOTE_MINTS rejects bad config', () => {
  assert.throws(() => R.parseQuoteMints('{bad'), /not valid JSON/);
  assert.throws(() => R.parseQuoteMints(JSON.stringify({ nope: { usd: 1 } })), /not a valid address/);
  assert.throws(() => R.parseQuoteMints(JSON.stringify({ [key('x')]: { pyth: 'DOGE' } })), /pyth must be/);
});

test('canonical pool PDA matches the example pool in the PumpSwap README', async () => {
  // docs/PUMP_SWAP_README.md: pool GseMAnNDvntR5uFePZ51yZBXzNSn7GdFPkfHwfr6d77J,
  // creator 9XDYTfQKwW8sHPqnFdUreMmtmffmkHVPGTNV2e3LKxNW (the pump pool-authority PDA)
  const base = '7LSsEoJGhLeZzGvDofTdNg7M3JttxQqGWNLo6vWMpump';
  assert.equal(await R.poolAuthorityPda(base), '9XDYTfQKwW8sHPqnFdUreMmtmffmkHVPGTNV2e3LKxNW');
  assert.equal(await R.canonicalPoolPda(base, C.WSOL_MINT), 'GseMAnNDvntR5uFePZ51yZBXzNSn7GdFPkfHwfr6d77J');
});

test('bonding curve PDA bump matches the FAQ example', async () => {
  // docs/FAQ.md lists bump 255 for this mint; check the address is a valid PDA.
  const addr = await R.bondingCurvePda('Coyj3LtKn1BNSgWc9HsGK5SKoGfEoDaymig4wrN6pump');
  assert.equal(addr, '7K1Y3AiXT5Pf16mhRV9FJU4WQcCFWJ8cdjAyqaATRKQN');
});

test('curveMarketCap handles decimals', () => {
  const r = curveMarketCap({ virtualQuoteReserves: 30_000_000_000n, virtualTokenReserves: 1_073_000_000_000_000n, supply: 1_000_000_000_000_000n, baseDecimals: 6, quoteDecimals: 9 });
  close(r.mcapQuote, 30 / 1.073);
  close(r.priceQuote, 30 / 1.073e9);
});

test('retries are left to the Rpc client: a failed batch rejects and can be retried', async () => {
  const chain = await solChain();
  const mint = key('flaky');
  chain.addMint(mint);
  await chain.addCurve(mint, {});
  chain.failNext = 1;
  const cy = cycle(chain);
  await assert.rejects(R.readCoin(cy, mint));
  const c = await R.readCoin(cycle(chain), mint);
  assert.ok(c.mcapUsd > 0);
});
