'use strict';
// Local preview: in-memory Postgres (pg-mem) and a simulated chain with
// clearly labeled SAMPLE coins. No Postgres, no RPC, nothing touches mainnet.
//
//   npm run dev            then open http://localhost:3000 and /admin (token: dev-admin)
//   PHASE=upcoming|live|closed npm run dev

const { Db } = require('../src/db');
const { Engine } = require('../src/engine');
const { createApp } = require('../src/app');
const C = require('../src/constants');
const { key, FakeChain, pgMemPool } = require('../test/helpers');

const HOUR = 3600 * 1000;
const PORT = Number(process.env.PORT || 3000);
const ADMIN_TOKEN = 'dev-admin';
const PHASE = process.env.PHASE || 'live';

const SAMPLES = [
  { label: 'SAMPLE Paper Plane', symbol: 'SPLANE', sol: 420, grad: true, x: 'sample_plane' },
  { label: 'SAMPLE Postcard', symbol: 'SCARD', sol: 260, grad: true, tg: 'sample_postcard' },
  { label: 'SAMPLE Wax Seal', symbol: 'SSEAL', sol: 140, x: 'sample_seal' },
  { label: 'SAMPLE Par Avion', symbol: 'SAVION', sol: 95, x: 'sample_avion', usdc: true },
  { label: 'SAMPLE Postmark', symbol: 'SMARK', sol: 61, x: 'sample_mark' },
  { label: 'SAMPLE Envelope', symbol: 'SENV', sol: 38, tg: 'sample_env' },
  { label: 'SAMPLE Tiny Stamp', symbol: 'STINY', sol: 9, x: 'sample_tiny' },
  { label: 'SAMPLE Odd Quote', symbol: 'SODD', sol: 50, x: 'sample_odd', unpriced: true },
  { label: 'SAMPLE Waiting', symbol: 'SWAIT', sol: 70, x: 'sample_wait', pending: true },
];

async function main() {
  const now = Date.now();
  const open = PHASE === 'upcoming' ? now + 26 * HOUR : PHASE === 'closed' ? now - 8 * 24 * HOUR : now - 3 * 24 * HOUR;
  const close = open + 7 * 24 * HOUR;

  const chain = new FakeChain();
  const solUsd = 150;
  const nowSec = () => Math.floor(Date.now() / 1000);
  const freshFeeds = () => chain.addPyth(C.PYTH_FEEDS.SOL, { price: solUsd, publishTime: nowSec() - 3 });
  await freshFeeds();
  chain.addMint(C.USDC_MINT, { decimals: 6, program: C.TOKEN_PROGRAM_ID });
  const oddQuote = key('sample-unpriced-quote');
  chain.addMint(oddQuote, { decimals: 6, program: C.TOKEN_PROGRAM_ID });

  let slot = 5000;
  const live = new Map();
  async function setCoin(s, mcapSol) {
    const quote = s.usdc ? C.USDC_MINT : s.unpriced ? oddQuote : C.DEFAULT_PUBKEY;
    const quoteUnits = s.usdc ? mcapSol * solUsd * 1e6 : mcapSol * 1e9;
    if (s.grad) {
      await chain.addCurve(s.mint, { complete: true, created_at_slot: BigInt(s.slot), quote_mint: quote });
      // price = quote / base; pool holds 200M tokens
      await chain.addPool(s.mint, C.WSOL_MINT, {
        baseBalance: 200_000_000_000_000n,
        quoteBalance: BigInt(Math.round(mcapSol * 0.2 * 1e9)) + 50_000_000n,
        virtualQuoteReserves: -50_000_000n,
      });
    } else {
      await chain.addCurve(s.mint, {
        virtual_token_reserves: 1_000_000_000_000_000n,
        virtual_quote_reserves: BigInt(Math.round(quoteUnits)),
        created_at_slot: BigInt(s.slot),
        quote_mint: quote,
      });
    }
  }
  for (const s of SAMPLES) {
    s.mint = key('dev-sample:' + s.label);
    s.slot = ++slot;
    chain.addMint(s.mint, { name: s.label, symbol: s.symbol });
    chain.blockTimes.set(s.slot, Math.floor((open + 2 * HOUR) / 1000));
    live.set(s.mint, s.sol);
    await setCoin(s, s.sol);
  }
  // One unregistered sample coin you can register from the form.
  const spare = { label: 'SAMPLE Try Me', symbol: 'STRY', mint: key('dev-sample:spare'), slot: ++slot, sol: 33 };
  chain.addMint(spare.mint, { name: spare.label, symbol: spare.symbol });
  chain.blockTimes.set(spare.slot, Math.floor((open + 5 * HOUR) / 1000));
  await setCoin(spare, spare.sol);

  const db = new Db(pgMemPool());
  await db.migrate();
  await db.setSettings({
    name: 'Souvenir Dev Competition',
    prize_text: '3.5% of the $SOUVENIR supply goes to the top coins launched in the window.',
    open_at: open,
    close_at: close,
    split: [35, 25, 15, 10, 8, 7],
    min_mcap_usd: 5000,
    auto_approve: false,
  });

  const rpc = chain.rpc();
  // refreshSeconds is display only here: the dev loop below refreshes every 20s.
  const engine = new Engine({ db, rpc, refreshSeconds: 20, log: console, finalRetryDelayMs: 100 });

  // Seed entries and 48h of hourly history so sparklines have shape.
  for (const s of SAMPLES) {
    const e = await db.insertEntry({
      mint: s.mint,
      payout_wallet: key('dev-payout:' + s.label),
      x_handle: s.x || null,
      telegram: s.tg || null,
      name: s.label,
      symbol: s.symbol,
      creator: s.label.includes('Postmark') ? key('dev-payout:' + s.label) : key('creator:' + s.mint),
      status: s.pending ? 'pending' : 'approved',
      launch_time: open + 2 * HOUR,
      created_at: open + 3 * HOUR,
      quote_mint: null,
      quote_symbol: 'SOL',
      graduated: !!s.grad,
      mcap_usd: null,
      mcap_quote: null,
      usd_source: null,
      read_error: null,
      read_at: null,
    });
    const hourNow = Math.floor(now / HOUR);
    let v = s.sol * 0.55;
    for (let h = hourNow - 48; h < hourNow; h++) {
      v *= 1 + Math.sin(h * 0.7 + s.sol) * 0.05 + 0.012;
      await db.upsertPoint(e.id, h, v * solUsd, v);
    }
  }

  await engine.refresh();
  // Arms the close timer, or takes the final reading now when the close has passed.
  await engine.checkClose({ boot: true });

  // Drift prices every 20s so the live page visibly updates.
  setInterval(async () => {
    await freshFeeds();
    for (const s of SAMPLES) {
      const next = live.get(s.mint) * (1 + (Math.random() - 0.48) * 0.04);
      live.set(s.mint, next);
      await setCoin(s, next);
    }
    await engine.refresh().catch((e) => console.error(e.message));
  }, 20000).unref();

  const app = createApp({ db, engine, adminToken: ADMIN_TOKEN, now: () => Date.now() });
  app.listen(PORT, () => {
    console.log(`\nSouvenir dev preview (simulated chain, SAMPLE coins only)`);
    console.log(`  site   http://localhost:${PORT}`);
    console.log(`  admin  http://localhost:${PORT}/admin   token: ${ADMIN_TOKEN}`);
    console.log(`  phase  ${PHASE}`);
    console.log(`  try registering ${spare.mint}\n`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
