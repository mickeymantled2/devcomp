'use strict';
// Reads a pump.fun coin from chain and computes its market cap in quote units
// and in USD. Account layouts come from the IDLs (see idl.js).

const { PublicKey } = require('@solana/web3.js');
const { pump, amm } = require('./idl');
const bs58 = require('./bs58');
const C = require('./constants');
const { curveMarketCap, poolMarketCap, pythPriceUsd, tagged } = require('./pricing');

// ---------- addresses ----------

function isPubkey(s) {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44) return false;
  try {
    return bs58.decode(s).length === 32;
  } catch {
    return false;
  }
}

const pdaMemo = new Map();
async function findPda(seeds, programId) {
  const key = programId + ':' + seeds.map((s) => Buffer.from(s).toString('hex')).join(':');
  if (!pdaMemo.has(key)) {
    pdaMemo.set(
      key,
      PublicKey.findProgramAddress(seeds.map((s) => Buffer.from(s)), new PublicKey(programId)).then(([a]) => a.toBase58())
    );
  }
  return pdaMemo.get(key);
}

const pk = (s) => bs58.decode(s);
const u16le = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};

const bondingCurvePda = (mint) => findPda([Buffer.from('bonding-curve'), pk(mint)], C.PUMP_PROGRAM_ID);
const poolAuthorityPda = (mint) => findPda([Buffer.from('pool-authority'), pk(mint)], C.PUMP_PROGRAM_ID);
async function canonicalPoolPda(baseMint, quoteMint) {
  const authority = await poolAuthorityPda(baseMint);
  return poolPda(C.CANONICAL_POOL_INDEX, authority, baseMint, quoteMint);
}
const poolPda = (index, creator, baseMint, quoteMint) =>
  findPda([Buffer.from('pool'), u16le(index), pk(creator), pk(baseMint), pk(quoteMint)], C.PUMP_AMM_PROGRAM_ID);
const pythFeedPda = (feedIdHex, shard = 0) =>
  findPda([u16le(shard), Buffer.from(feedIdHex.replace(/^0x/, ''), 'hex')], C.PYTH_PUSH_ORACLE_PROGRAM_ID);
const metaplexPda = (mint) =>
  findPda([Buffer.from('metadata'), pk(C.METAPLEX_PROGRAM_ID), pk(mint)], C.METAPLEX_PROGRAM_ID);

// ---------- account helpers (jsonParsed encoding) ----------

function rawData(acc) {
  if (!acc) return null;
  if (Array.isArray(acc.data) && acc.data[1] === 'base64') return Buffer.from(acc.data[0], 'base64');
  return null;
}
function parsedInfo(acc, type) {
  const p = acc && acc.data && acc.data.parsed;
  if (!p || (type && p.type !== type)) return null;
  return p.info;
}
const isTokenProgram = (owner) => owner === C.TOKEN_PROGRAM_ID || owner === C.TOKEN_2022_PROGRAM_ID;

function token2022Metadata(mintInfo) {
  const ext = (mintInfo.extensions || []).find((e) => e.extension === 'tokenMetadata');
  if (!ext || !ext.state) return null;
  return { name: clean(ext.state.name), symbol: clean(ext.state.symbol) };
}
function metaplexMetadata(buf) {
  // Metaplex Metadata: key u8, update_authority pubkey, mint pubkey, name string, symbol string
  try {
    let o = 1 + 32 + 32;
    const nl = buf.readUInt32LE(o);
    const name = buf.subarray(o + 4, o + 4 + nl).toString('utf8');
    o += 4 + nl;
    const sl = buf.readUInt32LE(o);
    const symbol = buf.subarray(o + 4, o + 4 + sl).toString('utf8');
    return { name: clean(name), symbol: clean(symbol) };
  } catch {
    return null;
  }
}
const clean = (s) => String(s || '').replace(/\0/g, '').trim().slice(0, 64);

// ---------- quote mint configuration ----------

function defaultQuoteConfig() {
  return new Map([
    [C.DEFAULT_PUBKEY, { pyth: C.PYTH_FEEDS.SOL, symbol: 'SOL', decimals: 9 }],
    [C.WSOL_MINT, { pyth: C.PYTH_FEEDS.SOL, symbol: 'SOL' }],
    [C.USDC_MINT, { usd: 1, symbol: 'USDC' }],
    [C.USDT_MINT, { usd: 1, symbol: 'USDT' }],
  ]);
}

// QUOTE_MINTS env: JSON object { "<mint>": { "usd": 1, "symbol": "X" } }
// or { "<mint>": { "pyth": "BTC" | "SOL" | "<feed id hex>", "symbol": "X" } }
function parseQuoteMints(json) {
  const map = defaultQuoteConfig();
  if (!json) return map;
  let obj;
  try {
    obj = JSON.parse(json);
  } catch (e) {
    throw new Error(`QUOTE_MINTS is not valid JSON: ${e.message}`);
  }
  for (const [mint, cfg] of Object.entries(obj)) {
    if (!isPubkey(mint)) throw new Error(`QUOTE_MINTS: ${mint} is not a valid address`);
    const out = { symbol: cfg.symbol ? String(cfg.symbol).slice(0, 12) : undefined };
    if (cfg.usd !== undefined) {
      const usd = Number(cfg.usd);
      if (!(usd > 0)) throw new Error(`QUOTE_MINTS: ${mint} usd must be a positive number`);
      out.usd = usd;
    } else if (cfg.pyth) {
      const named = C.PYTH_FEEDS[String(cfg.pyth).toUpperCase()];
      const feed = named || String(cfg.pyth).replace(/^0x/, '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(feed)) throw new Error(`QUOTE_MINTS: ${mint} pyth must be SOL, BTC or a 32 byte feed id`);
      out.pyth = feed;
    } else {
      throw new Error(`QUOTE_MINTS: ${mint} needs "usd" or "pyth"`);
    }
    map.set(mint, out);
  }
  return map;
}

// ---------- refresh cycle (shared cache + batching) ----------

class Cycle {
  constructor(rpc, { quoteConfig = defaultQuoteConfig(), nowSec, pythMaxAgeSec = 120, maxDepth = C.MAX_QUOTE_DEPTH } = {}) {
    this.rpc = rpc;
    this.quoteConfig = quoteConfig;
    this.nowSec = nowSec ?? Math.floor(Date.now() / 1000);
    this.pythMaxAgeSec = pythMaxAgeSec;
    this.maxDepth = maxDepth;
    this.cache = new Map();
    this.memo = new Map();
    this.queue = [];
    this.flushScheduled = false;
    this.slot = 0;
    this.rpcCalls = 0;
  }

  // Loads accounts, batching every request made in the same tick into one
  // getMultipleAccounts call. Each address is fetched at most once per cycle.
  load(addresses) {
    return Promise.all(
      addresses.map((a) => {
        if (!this.cache.has(a)) {
          this.cache.set(a, new Promise((resolve, reject) => this.queue.push({ a, resolve, reject })));
          this.scheduleFlush();
        }
        return this.cache.get(a);
      })
    );
  }

  scheduleFlush() {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(async () => {
      const q = this.queue;
      this.queue = [];
      this.flushScheduled = false;
      if (!q.length) return;
      try {
        this.rpcCalls++;
        const r = await this.rpc.getMultipleAccounts(q.map((x) => x.a));
        this.slot = Math.max(this.slot, r.slot || 0);
        q.forEach((x, i) => x.resolve(r.accounts[i] || null));
      } catch (e) {
        q.forEach((x) => {
          this.cache.delete(x.a);
          x.reject(e);
        });
      }
    });
  }

  once(key, fn) {
    if (!this.memo.has(key)) this.memo.set(key, fn());
    return this.memo.get(key);
  }
}

// ---------- reading a coin ----------

async function readCoin(cycle, mint, { depth = 0, withMetadata = false } = {}) {
  // Keyed by depth too, so a quote chain that loops back on itself recurses
  // until the depth limit instead of waiting on its own pending read.
  return cycle.once(`coin:${mint}:${withMetadata}:${depth}`, () => readCoinUncached(cycle, mint, depth, withMetadata));
}

async function readCoinUncached(cycle, mint, depth, withMetadata) {
  if (!isPubkey(mint)) throw tagged('BAD_ADDRESS', 'not a valid Solana address');
  const curveAddr = await bondingCurvePda(mint);
  const [mintAcc, curveAcc] = await cycle.load([mint, curveAddr]);
  if (!mintAcc) throw tagged('NOT_FOUND', 'no account exists at this address');
  const mintInfo = isTokenProgram(mintAcc.owner) ? parsedInfo(mintAcc, 'mint') : null;
  if (!mintInfo) throw tagged('NOT_PUMP', 'this address is not a token mint');
  if (!curveAcc || curveAcc.owner !== C.PUMP_PROGRAM_ID) {
    throw tagged('NOT_PUMP', 'not a pump.fun coin (no pump bonding curve for this mint)');
  }
  let curve;
  let missing;
  try {
    ({ value: curve, missing } = pump.decodeAccount('BondingCurve', rawData(curveAcc)));
  } catch {
    throw tagged('NOT_PUMP', 'not a pump.fun coin (bonding curve account is invalid)');
  }

  const supply = BigInt(mintInfo.supply);
  const baseDecimals = mintInfo.decimals;
  const quoteMintField = curve.quote_mint; // default pubkey means SOL
  const isSol = quoteMintField === C.DEFAULT_PUBKEY;
  const poolQuoteMint = isSol ? C.WSOL_MINT : quoteMintField;

  // quote decimals
  let quoteDecimals = 9;
  let quoteSymbol = 'SOL';
  if (!isSol) {
    const [qAcc] = await cycle.load([quoteMintField]);
    const qInfo = qAcc && isTokenProgram(qAcc.owner) ? parsedInfo(qAcc, 'mint') : null;
    if (!qInfo) throw tagged('QUOTE_MINT_MISSING', `quote mint ${quoteMintField} could not be read`);
    quoteDecimals = qInfo.decimals;
    const cfg = cycle.quoteConfig.get(quoteMintField);
    const md = token2022Metadata(qInfo);
    quoteSymbol = (cfg && cfg.symbol) || (md && md.symbol) || quoteMintField.slice(0, 4);
  }

  let mc;
  let graduated = false;
  let migrating = false;
  let poolAddr = null;
  let poolMissing = [];
  if (curve.complete) {
    poolAddr = await canonicalPoolPda(mint, poolQuoteMint);
    const [poolAcc] = await cycle.load([poolAddr]);
    if (poolAcc && poolAcc.owner === C.PUMP_AMM_PROGRAM_ID) {
      const { value: pool, missing: pm } = amm.decodeAccount('Pool', rawData(poolAcc));
      poolMissing = pm;
      if (pool.base_mint !== mint) throw tagged('POOL_MISMATCH', 'canonical pool base mint does not match');
      const [baseVault, quoteVault] = await cycle.load([pool.pool_base_token_account, pool.pool_quote_token_account]);
      const b = parsedInfo(baseVault, 'account');
      const q = parsedInfo(quoteVault, 'account');
      if (!b || !q) throw tagged('POOL_VAULT_MISSING', 'pool token accounts could not be read');
      mc = poolMarketCap({
        poolQuoteBalance: BigInt(q.tokenAmount.amount),
        virtualQuoteReserves: pool.virtual_quote_reserves,
        poolBaseBalance: BigInt(b.tokenAmount.amount),
        supply,
        baseDecimals,
        quoteDecimals,
      });
      graduated = true;
    } else {
      // Curve complete, pool not created yet: price at the final curve reserves.
      migrating = true;
    }
  }
  if (!mc) {
    mc = curveMarketCap({
      virtualQuoteReserves: curve.virtual_quote_reserves,
      virtualTokenReserves: curve.virtual_token_reserves,
      supply,
      baseDecimals,
      quoteDecimals,
    });
  }
  if (!mc) {
    // Coins that graduated before PumpSwap existed (2024 to early 2025) migrated
    // to Raydium: the curve is emptied and there is no canonical PumpSwap pool.
    if (curve.complete && !graduated) throw tagged('LEGACY_RAYDIUM', 'graduated to Raydium before PumpSwap, not supported');
    throw tagged('NO_PRICE', 'reserves are empty, no price');
  }

  const usd = await resolveQuoteUsd(cycle, quoteMintField, depth);
  const priceUsd = usd.usd != null ? mc.priceQuote * usd.usd : null;
  const mcapUsd = usd.usd != null ? mc.mcapQuote * usd.usd : null;

  let name = null;
  let symbol = null;
  if (withMetadata) {
    const md = token2022Metadata(mintInfo);
    if (md) ({ name, symbol } = md);
    else {
      const [mdAcc] = await cycle.load([await metaplexPda(mint)]);
      const m = mdAcc && mdAcc.owner === C.METAPLEX_PROGRAM_ID ? metaplexMetadata(rawData(mdAcc)) : null;
      if (m) ({ name, symbol } = m);
    }
  }

  const tax = curve.tax_exempt_creator;
  return {
    mint,
    bondingCurve: curveAddr,
    pool: graduated ? poolAddr : null,
    graduated,
    migrating,
    complete: curve.complete,
    mayhem: !!curve.is_mayhem_mode,
    tokenTotalSupply: curve.token_total_supply.toString(),
    quoteMint: isSol ? null : quoteMintField,
    quoteSymbol,
    quoteDecimals,
    baseDecimals,
    supply: supply.toString(),
    mcapQuote: mc.mcapQuote,
    priceQuote: mc.priceQuote,
    priceUsd,
    mcapUsd,
    quoteUsd: usd.usd,
    usdSource: usd.source || null,
    usdError: usd.reason || null,
    creator: tax && tax !== C.DEFAULT_PUBKEY ? tax : curve.creator,
    curveCreator: curve.creator,
    createdAtSlot: Number(curve.created_at_slot),
    depth: curve.depth,
    legacyMissing: [...missing, ...poolMissing],
    name,
    symbol,
    slot: cycle.slot,
  };
}

async function resolveQuoteUsd(cycle, quoteMint, depth) {
  return cycle.once(`usd:${quoteMint}:${depth}`, async () => {
    const cfg = cycle.quoteConfig.get(quoteMint);
    if (cfg && cfg.usd) return { usd: cfg.usd, source: `${cfg.symbol || 'fixed'}=1` };
    if (cfg && cfg.pyth) {
      const addr = await pythFeedPda(cfg.pyth);
      const [acc] = await cycle.load([addr]);
      if (!acc) return { usd: null, reason: `Pyth feed account ${addr} not found` };
      if (acc.owner !== C.PYTH_RECEIVER_PROGRAM_ID) return { usd: null, reason: 'Pyth feed account has the wrong owner' };
      try {
        const p = pythPriceUsd(rawData(acc), {
          expectedFeedId: cfg.pyth,
          nowSec: cycle.nowSec,
          maxAgeSec: cycle.pythMaxAgeSec,
        });
        return { usd: p.price, source: `pyth ${cfg.symbol || ''}`.trim(), publishTime: p.publishTime };
      } catch (e) {
        return { usd: null, reason: e.message };
      }
    }
    // Not configured: maybe a pump coin. Price it through its own curve or pool.
    if (depth + 1 > cycle.maxDepth) return { usd: null, reason: 'quote chain is deeper than the limit' };
    try {
      const q = await readCoin(cycle, quoteMint, { depth: depth + 1 });
      if (q.priceUsd == null) return { usd: null, reason: `quote coin ${quoteMint} has no USD price: ${q.usdError}` };
      return { usd: q.priceUsd, source: `via ${quoteMint.slice(0, 4)}..${quoteMint.slice(-4)}` };
    } catch (e) {
      if (e.code === 'NOT_PUMP' || e.code === 'NOT_FOUND') {
        return { usd: null, reason: `quote mint ${quoteMint} has no USD price source` };
      }
      throw e;
    }
  });
}

// Read many coins in one cycle. Errors are returned per coin, not thrown.
async function readCoins(cycle, mints, opts = {}) {
  return Promise.all(
    mints.map((m) =>
      readCoin(cycle, m, opts).then(
        (coin) => ({ mint: m, coin }),
        (error) => ({ mint: m, error })
      )
    )
  );
}

// Launch time in unix seconds. Uses created_at_slot when the curve has it;
// otherwise walks the bonding curve's signature history back to the start.
async function launchTime(rpc, coin, { maxPages = 5 } = {}) {
  if (coin.createdAtSlot > 0) {
    const t = await rpc.call('getBlockTime', [coin.createdAtSlot]);
    if (t) return { time: t, exact: true, method: 'created_at_slot' };
  }
  let before;
  let oldest = null;
  for (let page = 0; page < maxPages; page++) {
    const sigs = await rpc.call('getSignaturesForAddress', [coin.bondingCurve, { limit: 1000, before, commitment: 'confirmed' }]);
    if (!sigs.length) break;
    const last = sigs[sigs.length - 1];
    oldest = last.blockTime || oldest;
    before = last.signature;
    if (sigs.length < 1000) return { time: oldest, exact: true, method: 'signatures' };
  }
  // History too long to walk: the oldest time seen is an upper bound on launch.
  return { time: oldest, exact: false, method: 'signatures-truncated' };
}

module.exports = {
  isPubkey,
  findPda,
  bondingCurvePda,
  poolAuthorityPda,
  canonicalPoolPda,
  poolPda,
  pythFeedPda,
  parseQuoteMints,
  defaultQuoteConfig,
  Cycle,
  readCoin,
  readCoins,
  launchTime,
};
