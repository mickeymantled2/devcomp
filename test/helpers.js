'use strict';
// Synthesized chain for tests. Account buffers are built with the same IDLs
// the decoder reads, so tests exercise the real layouts.
const crypto = require('node:crypto');
const { pump, amm, pyth } = require('../src/idl');
const bs58 = require('../src/bs58');
const C = require('../src/constants');
const R = require('../src/reader');

// Deterministic valid public key from a label.
function key(label) {
  return bs58.encode(crypto.createHash('sha256').update(String(label)).digest());
}

class FakeChain {
  constructor() {
    this.accounts = new Map();
    this.blockTimes = new Map();
    this.signatures = new Map();
    this.calls = [];
    this.failNext = 0;
  }

  set(address, account) {
    this.accounts.set(address, account);
  }

  rawAccount(owner, buf) {
    return { owner, lamports: 1, executable: false, data: [Buffer.from(buf).toString('base64'), 'base64'] };
  }

  addMint(mint, { supply = 1_000_000_000_000_000n, decimals = 6, program = C.TOKEN_2022_PROGRAM_ID, name, symbol } = {}) {
    const info = { decimals, supply: supply.toString(), isInitialized: true, mintAuthority: null, freezeAuthority: null };
    if (name || symbol) info.extensions = [{ extension: 'tokenMetadata', state: { name, symbol, uri: '' } }];
    this.set(mint, { owner: program, lamports: 1, data: { program: 'spl-token-2022', parsed: { type: 'mint', info } } });
  }

  addTokenAccount(address, mint, amount) {
    this.set(address, {
      owner: C.TOKEN_PROGRAM_ID,
      lamports: 1,
      data: { program: 'spl-token', parsed: { type: 'account', info: { mint, tokenAmount: { amount: amount.toString() } } } },
    });
  }

  async addCurve(mint, fields, { truncateAfter } = {}) {
    const addr = await R.bondingCurvePda(mint);
    const value = {
      virtual_token_reserves: 1_073_000_000_000_000n,
      virtual_quote_reserves: 30_000_000_000n,
      real_token_reserves: 793_100_000_000_000n,
      real_quote_reserves: 0n,
      token_total_supply: 1_000_000_000_000_000n,
      complete: false,
      creator: key('creator:' + mint),
      quote_mint: C.DEFAULT_PUBKEY,
      tax_exempt_creator: key('creator:' + mint),
      created_at_slot: 0n,
      ...fields,
    };
    this.set(addr, this.rawAccount(C.PUMP_PROGRAM_ID, pump.encodeAccount('BondingCurve', value, { truncateAfter })));
    return addr;
  }

  async addPool(mint, quoteMint, { baseBalance, quoteBalance, virtualQuoteReserves = 0n, truncateAfter } = {}) {
    const addr = await R.canonicalPoolPda(mint, quoteMint);
    const baseVault = key('basevault:' + mint);
    const quoteVault = key('quotevault:' + mint);
    const value = {
      pool_bump: 255,
      index: 0,
      creator: await R.poolAuthorityPda(mint),
      base_mint: mint,
      quote_mint: quoteMint,
      lp_mint: key('lp:' + mint),
      pool_base_token_account: baseVault,
      pool_quote_token_account: quoteVault,
      lp_supply: 1n,
      coin_creator: C.DEFAULT_PUBKEY,
      virtual_quote_reserves: virtualQuoteReserves,
    };
    this.set(addr, this.rawAccount(C.PUMP_AMM_PROGRAM_ID, amm.encodeAccount('Pool', value, { truncateAfter })));
    this.addTokenAccount(baseVault, mint, baseBalance);
    this.addTokenAccount(quoteVault, quoteMint, quoteBalance);
    return addr;
  }

  async addPyth(feedId, { price, exponent = -8, publishTime, full = true, writtenFeedId } = {}) {
    const addr = await R.pythFeedPda(feedId);
    const value = {
      write_authority: key('pyth-writer'),
      verification_level: full ? { Full: {} } : { Partial: { num_signatures: 3 } },
      price_message: {
        feed_id: Buffer.from(writtenFeedId || feedId, 'hex'),
        price: BigInt(Math.round(price * 10 ** -exponent)),
        conf: 1000n,
        exponent,
        publish_time: BigInt(publishTime),
        prev_publish_time: BigInt(publishTime - 1),
        ema_price: BigInt(Math.round(price * 10 ** -exponent)),
        ema_conf: 1000n,
      },
      posted_slot: 1n,
    };
    this.set(addr, this.rawAccount(C.PYTH_RECEIVER_PROGRAM_ID, pyth.encodeAccount('PriceUpdateV2', value)));
    return addr;
  }

  // Minimal Rpc-compatible surface.
  rpc() {
    const chain = this;
    return {
      async getMultipleAccounts(addresses) {
        chain.calls.push(['getMultipleAccounts', addresses.length]);
        if (chain.failNext > 0) {
          chain.failNext--;
          throw new Error('simulated RPC failure');
        }
        return { slot: 1000, accounts: addresses.map((a) => chain.accounts.get(a) || null) };
      },
      async call(method, params) {
        chain.calls.push([method]);
        if (method === 'getBlockTime') return chain.blockTimes.get(params[0]) ?? null;
        if (method === 'getSignaturesForAddress') return chain.signatures.get(params[0]) || [];
        throw new Error('unsupported ' + method);
      },
    };
  }
}

// A standard SOL priced test chain.
async function solChain({ solUsd = 150, nowSec = 1_800_000_000 } = {}) {
  const chain = new FakeChain();
  await chain.addPyth(C.PYTH_FEEDS.SOL, { price: solUsd, publishTime: nowSec - 5 });
  await chain.addPyth(C.PYTH_FEEDS.BTC, { price: 100000, publishTime: nowSec - 5 });
  return chain;
}

function pgMemPool() {
  const { newDb } = require('pg-mem');
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  return new Pool();
}

module.exports = { key, FakeChain, solChain, pgMemPool };
