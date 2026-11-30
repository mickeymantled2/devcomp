'use strict';
// Pure market cap math. All reserve inputs are raw integer amounts (BigInt) in
// the token's smallest unit. Outputs are JS numbers in whole units.
const { pyth } = require('./idl');

const TEN = (d) => 10 ** d;

// Ratio a/b of two BigInts as a float without losing precision on huge values.
function ratio(a, b) {
  if (b === 0n) return null;
  const SCALE = 10n ** 18n;
  const neg = (a < 0n) !== (b < 0n);
  const aa = a < 0n ? -a : a;
  const bb = b < 0n ? -b : b;
  const whole = aa / bb;
  const frac = ((aa % bb) * SCALE) / bb;
  const v = Number(whole) + Number(frac) / 1e18;
  return neg ? -v : v;
}

// Before graduation.
// market cap (quote) = virtual_quote_reserves * mint_supply / virtual_token_reserves
// supply and virtual_token_reserves share the base decimals, so the result is in
// raw quote units; divide by 10^quoteDecimals for whole quote units.
function curveMarketCap({ virtualQuoteReserves, virtualTokenReserves, supply, baseDecimals, quoteDecimals }) {
  if (virtualTokenReserves <= 0n) return null;
  const mcapRawQuote = ratio(virtualQuoteReserves * supply, virtualTokenReserves);
  const priceQuote = ratio(virtualQuoteReserves, virtualTokenReserves) * TEN(baseDecimals) / TEN(quoteDecimals);
  return { mcapQuote: mcapRawQuote / TEN(quoteDecimals), priceQuote };
}

// After graduation (PumpSwap canonical pool).
// effective quote = pool quote vault balance + pool.virtual_quote_reserves (signed i128)
// price = effective quote / pool base vault balance
function poolMarketCap({ poolQuoteBalance, virtualQuoteReserves, poolBaseBalance, supply, baseDecimals, quoteDecimals }) {
  if (poolBaseBalance <= 0n) return null;
  let effectiveQuote = BigInt(poolQuoteBalance) + BigInt(virtualQuoteReserves);
  // The program guarantees this is never negative; clamp defensively.
  if (effectiveQuote < 0n) effectiveQuote = 0n;
  const mcapRawQuote = ratio(effectiveQuote * supply, poolBaseBalance);
  const priceQuote = ratio(effectiveQuote, poolBaseBalance) * TEN(baseDecimals) / TEN(quoteDecimals);
  return { mcapQuote: mcapRawQuote / TEN(quoteDecimals), priceQuote, effectiveQuote };
}

// Decode a Pyth PriceUpdateV2 account and convert to a USD price.
// Rejects: wrong account type, feed id mismatch, partial verification, stale.
function pythPriceUsd(data, { expectedFeedId, nowSec, maxAgeSec }) {
  let decoded;
  try {
    decoded = pyth.decodeAccount('PriceUpdateV2', data);
  } catch {
    throw tagged('PYTH_BAD_ACCOUNT', 'price feed account is not a Pyth PriceUpdateV2');
  }
  if (decoded.missing.length) throw tagged('PYTH_BAD_ACCOUNT', 'price feed account is truncated');
  const v = decoded.value;
  const feedId = Buffer.from(v.price_message.feed_id).toString('hex');
  if (feedId !== expectedFeedId.replace(/^0x/, '').toLowerCase()) {
    throw tagged('PYTH_FEED_MISMATCH', `feed id ${feedId} does not match ${expectedFeedId}`);
  }
  if (!v.verification_level.Full) throw tagged('PYTH_UNVERIFIED', 'price update is only partially verified');
  const publishTime = Number(v.price_message.publish_time);
  const age = nowSec - publishTime;
  if (age > maxAgeSec) throw tagged('PYTH_STALE', `price is ${age}s old (max ${maxAgeSec}s)`);
  const price = Number(v.price_message.price) * 10 ** v.price_message.exponent;
  if (!(price > 0)) throw tagged('PYTH_BAD_PRICE', 'price is not positive');
  return { price, publishTime, conf: Number(v.price_message.conf) * 10 ** v.price_message.exponent };
}

function tagged(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

module.exports = { ratio, curveMarketCap, poolMarketCap, pythPriceUsd, tagged };
