'use strict';
// Reads real coins from mainnet with the contest reader and compares the
// result with what pump.fun's frontend API reports for the same coins.
//
//   RPC_URL=... node scripts/check-mainnet.js                 sample live coins from pump.fun lists
//   RPC_URL=... node scripts/check-mainnet.js <mint> ...      read specific coins (compared when listed)

const { Rpc } = require('../src/rpc');
const { Cycle, readCoins, launchTime, parseQuoteMints } = require('../src/reader');

const API = 'https://frontend-api-v3.pump.fun/coins';
async function pumpList(params) {
  const qs = new URLSearchParams({ offset: 0, limit: 50, includeNsfw: 'false', ...params });
  const r = await fetch(`${API}?${qs}`, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`pump.fun list HTTP ${r.status}`);
  return r.json();
}

const pct = (a, b) => (a != null && b ? (a / b - 1) * 100 : null);
const fp = (x) => (x == null ? '   n/a ' : (x >= 0 ? '+' : '') + x.toFixed(2) + '%');
const usd = (n) => (n == null ? 'n/a' : '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 }));

async function main() {
  const mints = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (!process.env.RPC_URL) throw new Error('set RPC_URL');
  const rpc = new Rpc(process.env.RPC_URL);

  // pump.fun snapshot first, then our read immediately after, to keep timing close.
  let lists = [[]];
  try {
    lists = await Promise.all([
      pumpList({ sort: 'last_trade_timestamp', order: 'DESC' }),
      pumpList({ sort: 'market_cap', order: 'DESC' }),
      pumpList({ sort: 'last_trade_timestamp', order: 'DESC', offset: 50 }),
    ]);
  } catch (e) {
    console.log('pump.fun lookup failed:', e.message);
  }
  const pf = new Map();
  for (const c of lists.flat()) pf.set(c.mint, c);
  const targets = mints.length ? mints : [...pf.keys()];
  const cycle = new Cycle(rpc, { quoteConfig: parseQuoteMints(process.env.QUOTE_MINTS) });
  const t0 = Date.now();
  const results = await readCoins(cycle, targets, { withMetadata: true });
  console.log(`read ${targets.length} coins at slot ${cycle.slot} in ${cycle.rpcCalls} batches, ${Date.now() - t0}ms\n`);

  const rows = results.map((r) => {
    const p = pf.get(r.mint);
    if (r.error) return { mint: r.mint, error: `${r.error.code || ''} ${r.error.message}`, p };
    const c = r.coin;
    const pq = p ? Number(p.market_cap_quote ?? p.market_cap) : null;
    return { mint: r.mint, c, p, dq: p ? pct(c.mcapQuote, pq) : null, du: p ? pct(c.mcapUsd, p.usd_market_cap) : null };
  });

  for (const row of rows) {
    if (row.error) {
      console.log(`${row.mint}  ERROR ${row.error}${row.p ? `  (pump.fun complete=${row.p.complete})` : ''}`);
      continue;
    }
    const c = row.c;
    const kind = c.graduated ? 'GRAD ' : c.migrating ? 'MIGR ' : 'CURVE';
    const tags = [
      c.quoteSymbol !== 'SOL' ? `quote ${c.quoteSymbol}` : '',
      c.mayhem ? 'mayhem' : '',
      c.depth ? `depth ${c.depth}` : '',
      c.legacyMissing.length ? 'legacy' : '',
      c.supply !== c.tokenTotalSupply ? `supply ${(Number(c.supply) / 1e15).toFixed(3)}B` : '',
    ].filter(Boolean);
    console.log(
      `${row.mint}  ${kind}  ours ${usd(c.mcapUsd).padStart(12)}  pf ${usd(row.p?.usd_market_cap).padStart(12)}  dUSD ${fp(row.du)}  dQuote ${fp(row.dq)}  $${(c.symbol || '').slice(0, 10)}${tags.length ? '  [' + tags.join(', ') + ']' : ''}`
    );
  }

  const groups = {
    'curve, SOL': (r) => r.c && !r.c.graduated && !r.c.mayhem && r.c.quoteSymbol === 'SOL',
    'graduated, SOL': (r) => r.c && r.c.graduated && !r.c.mayhem && r.c.quoteSymbol === 'SOL',
    'non-SOL quote': (r) => r.c && r.c.quoteSymbol !== 'SOL' && !r.c.mayhem,
    mayhem: (r) => r.c && r.c.mayhem,
  };
  const med = (xs) => {
    const v = xs.filter((x) => x != null).map(Math.abs).sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : null;
  };
  console.log('\nsummary: median absolute difference vs pump.fun (coins pump.fun listed)');
  for (const [name, f] of Object.entries(groups)) {
    const g = rows.filter((r) => r.p && f(r));
    console.log(`  ${name.padEnd(16)} n=${String(g.length).padStart(3)}  quote ${fp(med(g.map((r) => r.dq)))}  usd ${fp(med(g.map((r) => r.du)))}`);
  }
  const errs = rows.filter((r) => r.error);
  if (errs.length) console.log(`  errors: ${errs.length}`);

  for (const row of rows.filter((r) => r.c).slice(0, 2)) {
    const lt = await launchTime(rpc, row.c);
    const created = row.p?.created_timestamp;
    console.log(`  launch ${row.mint.slice(0, 6)}: ${new Date(lt.time * 1000).toISOString()} (${lt.method})${created ? `, pump.fun ${new Date(created).toISOString()}` : ''}`);
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
