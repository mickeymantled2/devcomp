# Souvenir Dev Competition

A leaderboard site for the Souvenir dev competition. Devs launch a coin on pump.fun inside a 7 day window, register it, and are ranked by market cap at the exact close of the window. The prize is 3.5% of the $SOUVENIR supply, split by place.

Market caps are read straight from Solana: the pump bonding curve before graduation, the canonical PumpSwap pool after, and Pyth oracle accounts for USD. No price APIs are used.

![Public page at 400px wide](docs/preview-400px.jpg)

## Stack

- Node 22, Express 5, Postgres via `pg`
- Plain HTML, CSS and JS in `public/`
- Dependencies: `express`, `express-rate-limit`, `pg`, `@solana/web3.js`. Tests use `pg-mem`.

```
server.js              entry point
src/idl.js             IDL driven account decoder (no hand written byte offsets)
src/reader.js          reads a coin from chain, prices it, resolves USD
src/pricing.js         market cap math and Pyth price parsing
src/rpc.js             JSON-RPC client, retries on 429 and 5xx
src/engine.js          refresh loop, final snapshot, registration
src/contest.js         settings, phase, ranking, CSV
src/app.js             HTTP routes
src/db.js              schema and queries
idl/                   pump.json and pump_amm.json from pump-fun/pump-public-docs, plus the Pyth price account layout
public/                index.html, admin.html, app.js, admin.js, style.css
scripts/dev.js         local preview with an in-memory database and SAMPLE coins
scripts/check-mainnet.js  compare the reader with pump.fun on live coins
test/                  node:test suites
```

## Local preview, no Postgres or RPC needed

```bash
npm install
```

```bash
npm run dev
```

Open http://localhost:3000 and http://localhost:3000/admin (token `dev-admin`). The preview runs on pg-mem with a simulated chain. Every coin is named `SAMPLE ...`, prices drift every 20 seconds, and the console prints one unregistered sample address you can submit through the form. Set `PHASE=upcoming` or `PHASE=closed` to see the other countdown states.

## Tests

```bash
npm test
```

38 tests. The decoder and math tests build account buffers from the same IDLs the reader uses: a curve coin, a graduated coin with negative `virtual_quote_reserves`, a coin quoted in another pump coin, a non pump address, short legacy accounts, a stale or mismatched price feed, a quote chain that loops, and the pool PDA from the PumpSwap README example. The API tests run against pg-mem: validation errors, duplicates, pending then approved, ranking with a split and a minimum market cap, launch before the window, mayhem coins refused, registration after the close, the final snapshot and a late boot, CSV export, and admin auth.

## Running against real Postgres and mainnet

```bash
DATABASE_URL=postgres://... ADMIN_TOKEN=some-long-secret RPC_URL=https://your-rpc npm start
```

The schema is created on boot. To compare the reader with pump.fun on live coins:

```bash
RPC_URL=https://your-rpc npm run check:mainnet
```

### Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres connection string |
| `ADMIN_TOKEN` | yes | Secret for the admin page and admin API, sent as the `x-admin-token` header |
| `RPC_URL` | yes | Solana mainnet RPC. Without it, registration and refreshes are off |
| `REFRESH_SECONDS` | no | How often approved and pending coins are read. Default 120 |
| `PYTH_MAX_AGE_SECONDS` | no | Oldest acceptable Pyth price. Default 120 |
| `QUOTE_MINTS` | no | Extra quote assets, see below |
| `PORT` | no | Default 3000 |

## Deploy on Render

`render.yaml` is a Blueprint with one web service (`starter`, always on, a single instance) and one Postgres database (`basic-256mb`). Both are paid plans. A free web service sleeps when idle and would miss the timer at the close, so the web service needs a paid instance.

1. Push this repo to GitHub.
2. In Render, choose New, then Blueprint, and pick the repo. Review the plans before you confirm.
3. Set `RPC_URL` in the service's environment. `DATABASE_URL` comes from the database and `ADMIN_TOKEN` is generated. Copy the token from the dashboard to sign in at `/admin`.
4. Open `/admin` and set the window and the prize split.

Keep the service at one instance. The close timer runs in the web process, and a second instance would take a second reading.

## Admin

`/admin` asks for the admin token and keeps it in session storage for the tab.

- **Entries**: approve, reject, or return to pending. Edit the coin name and ticker. Each card shows the coin address, the payout wallet, the creator wallet read from the bonding curve, and a red flag when the creator matches the payout wallet.
- **Settings**, saved to the database and applied at once with no redeploy:
  - contest name and prize text
  - window open and close (entered in your local time, shown in UTC too)
  - prize split as percentages by place, for example `35, 25, 15, 10, 8, 7`. Empty by default, so no place is paid until you set it. The total must be 100 or less.
  - minimum market cap in USD to place
  - rules, one per line
  - auto approve
- **Read market caps now** runs a refresh immediately.
- **Export results CSV**: rank, share, coin name, ticker, mint, payout wallet, X, Telegram, USD and quote market cap, graduated, and whether the values are final or live. Text starting with `=`, `+`, `-` or `@` is prefixed so spreadsheets do not run it.
- **Discard final snapshot** clears the final values. If the close is already past, a new final reading is taken right away, so move the close first if you want to reopen the contest.

The snapshot panel shows when the final reading was taken, its slot, and how many seconds after the close it ran.

## Registration rules

- Coin address and payout wallet must be valid Solana public keys, and must differ.
- X handles: 1 to 15 letters, numbers or underscores. Telegram: 5 to 32 characters. URLs like `x.com/name` and `t.me/name` are accepted. At least one of the two is required.
- Duplicate coins are refused. Registration closes at the close.
- The coin is read from chain on submit. Anything without a pump bonding curve owned by the pump program is refused. Mayhem mode coins (`is_mayhem_mode` on the curve) are refused. Name and ticker come from the Token-2022 metadata extension, or from Metaplex metadata for older SPL coins.
- Launch time comes from the curve's `created_at_slot` and `getBlockTime`. Curves written before that field existed fall back to the curve's signature history. Coins launched before the window opened are refused.
- New entries are pending unless auto approve is on.
- Rate limited to 8 attempts per 15 minutes per IP, plus a hidden honeypot field.
- Payout wallets are never returned by the public API.

## How market cap is computed

Layouts are read at runtime from `idl/pump.json` and `idl/pump_amm.json`, copied from [pump-fun/pump-public-docs](https://github.com/pump-fun/pump-public-docs) at commit `e244b35` (Nov 28 2026, block 0 tax update). The decoder walks the IDL field list, so no offsets are written by hand. Accounts shorter than the current layout are padded with zeros, which reads missing trailing fields as zero, false or the default pubkey, as the pump docs specify. A test checks the decoded layout against the documented sizes (BondingCurve 206 bytes, `created_at_slot` at 166..174).

**Before graduation.** Read the bonding curve PDA, seeds `["bonding-curve", mint]` on the Pump program.

```
market cap (quote) = virtual_quote_reserves * mint supply / virtual_token_reserves
```

Supply and token reserves share the coin's decimals, so the result is in raw quote units, then divided by 10^quote decimals.

**After graduation** (`complete` is true). Read the canonical PumpSwap pool: seeds `["pool", u16 0 little endian, pool authority, base mint, quote mint]` on the PumpSwap program, where the pool authority is the Pump PDA `["pool-authority", mint]` and the quote mint is wrapped SOL for SOL paired coins. The derivation is tested against the example pool in the PumpSwap README.

```
price = (pool quote vault balance + pool.virtual_quote_reserves) / pool base vault balance
market cap = price * mint supply
```

`virtual_quote_reserves` is a signed i128. It is negative while protocol and creator fees wait in the vault to be swept, which keeps those fees out of the price. If the curve is complete but the pool does not exist yet, the final curve reserves are used. Coins that graduated to Raydium before PumpSwap existed (2024 to early 2025) are reported as unsupported; they launched long before any window.

**Quote to USD.** The quote asset is `curve.quote_mint`. The default pubkey means SOL.

- SOL and wrapped SOL: Pyth push oracle account for SOL/USD. BTC/USD is built in for any BTC mint you add.
- USDC and USDT count as 1.
- A coin quoted in another pump coin is priced through that coin's own curve or pool, recursively, up to depth 6 (pump allows 5).
- Anything else has no USD price unless you add it to `QUOTE_MINTS`.

Pyth accounts are the push oracle PDAs `[shard 0 as u16, feed id]` of `pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT`. A price is accepted only if the account is owned by the Pyth receiver, the stored feed id matches, the update is fully verified, and it is no older than `PYTH_MAX_AGE_SECONDS`. The SOL and BTC accounts and feed ids were checked on mainnet.

If USD cannot be resolved, the quote market cap is stored and shown, no USD value is shown, and the coin does not rank.

`QUOTE_MINTS` is a JSON object:

```json
{
  "<mint>": { "usd": 1, "symbol": "USD1" },
  "<mint>": { "pyth": "BTC", "symbol": "wBTC" },
  "<mint>": { "pyth": "<32 byte Pyth feed id in hex>", "symbol": "TSLAx" }
}
```

**RPC use.** Reads go through `getMultipleAccounts` with `jsonParsed`, batched up to 100 per call. Every read made in the same tick of a refresh shares one call, and each account is fetched at most once per cycle, so shared quote coins and price feeds are fetched once. Requests retry with backoff on 429, 5xx and network errors.

## Refresh and the final snapshot

- Every `REFRESH_SECONDS` all approved and pending coins are read, and one point per hour is kept for the sparkline and the 24h change.
- On boot and whenever settings change, a timer is armed for the exact close. When it fires, every entry is read once more (coins that fail are retried twice), and the values are stored in separate final columns with the slot. From then on ranking uses only the final values.
- If the service was down at the close, the reading is taken on boot and the delay in seconds is recorded and shown on the admin page.

## Mainnet check, Nov 30 2026

`npm run check:mainnet` read 111 live coins and compared them with pump.fun's own API, fetched just before the read:

| Group | Coins | Median difference, quote units | Median difference, USD |
| --- | --- | --- | --- |
| Bonding curve, SOL | 14 | 0.00% | 0.05% |
| Graduated, SOL | 37 | 0.00% | 0.05% |
| Non SOL quote (USDC, pump coins, tokenized stocks) | 20 | 0.00% | 0.21% |
| Mayhem mode coins | 19 | +100% | +100% |

- Quote unit market caps match pump.fun. The small USD gap comes from SOL price sources: Pyth here, pump.fun's own feed there.
- A few very active coins differed by 1% to 12% in one run and flipped sign in the next, because pump.fun's list is cached for a few seconds.
- Mayhem mode coins mint 2B tokens, with 1B held by the mayhem program's vault, so they read exactly double what pump.fun shows. They are not allowed in the competition and registration refuses them, so this never affects ranking.
- Coins quoted in assets with no configured USD source (PUMP, tokenized stocks, other listed quote mints) show a quote market cap but no USD value.
- Launch times from `created_at_slot` matched pump.fun's creation timestamps to the second.

## Security notes

- All user supplied text is rendered with `textContent`. A strict Content Security Policy allows no inline scripts or styles.
- The admin token is compared in constant time (both sides hashed, then `timingSafeEqual`).
- Admin and public endpoints are rate limited. The app trusts one proxy hop for client IPs, which matches Render.
