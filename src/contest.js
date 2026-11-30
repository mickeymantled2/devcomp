'use strict';
// Contest settings, phase, ranking and CSV export. Pure functions.

const DEFAULT_RULES = [
  'Launch a new coin on pump.fun inside the contest window. Mayhem mode coins are not allowed.',
  'Register the coin contract address with a payout wallet and an X or Telegram handle.',
  'Entries are reviewed before they appear on the leaderboard.',
  'Ranking is by market cap at the exact close of the window, read onchain.',
  'Coins below the minimum market cap do not place.',
  'Prizes are paid in $SOUVENIR to the registered payout wallet.',
].join('\n');

const DEFAULTS = {
  name: 'Souvenir Dev Competition',
  prize_text: '3.5% of the $SOUVENIR supply goes to the top coins launched in the window.',
  open_at: null,
  close_at: null,
  split: [],
  min_mcap_usd: 0,
  rules: DEFAULT_RULES,
  auto_approve: false,
};

const PUBLIC_KEYS = Object.keys(DEFAULTS);

function normalizeSettings(raw) {
  const s = { ...DEFAULTS };
  for (const k of PUBLIC_KEYS) if (raw[k] !== undefined) s[k] = raw[k];
  return {
    ...s,
    final_taken_at: raw.final_taken_at ?? null,
    final_late_seconds: raw.final_late_seconds ?? null,
    final_slot: raw.final_slot ?? null,
    last_refresh_at: raw.last_refresh_at ?? null,
  };
}

function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(n) ? n : NaN;
}

// Validate an admin settings patch. Returns { ok, value | errors }.
function validateSettingsPatch(body, current) {
  const errors = [];
  const out = {};
  const str = (k, max, min = 0) => {
    if (body[k] === undefined) return;
    const v = String(body[k] ?? '').trim();
    if (v.length < min || v.length > max) errors.push(`${k} must be ${min} to ${max} characters`);
    else out[k] = v;
  };
  str('name', 80, 1);
  str('prize_text', 500);
  str('rules', 6000);
  for (const k of ['open_at', 'close_at']) {
    if (body[k] === undefined) continue;
    const ms = toMs(body[k]);
    if (Number.isNaN(ms)) errors.push(`${k} is not a valid date`);
    else out[k] = ms;
  }
  if (body.split !== undefined) {
    let arr = body.split;
    if (typeof arr === 'string') arr = arr.split(/[\s,]+/).filter(Boolean);
    if (!Array.isArray(arr) || arr.length > 100) errors.push('split must be a list of up to 100 percentages');
    else {
      const nums = arr.map(Number);
      if (nums.some((n) => !Number.isFinite(n) || n < 0)) errors.push('split values must be numbers of 0 or more');
      else if (nums.reduce((a, b) => a + b, 0) > 100.0001) errors.push('split must add up to 100 or less');
      else out.split = nums;
    }
  }
  if (body.min_mcap_usd !== undefined) {
    const n = Number(body.min_mcap_usd || 0);
    if (!Number.isFinite(n) || n < 0) errors.push('min_mcap_usd must be 0 or more');
    else out.min_mcap_usd = n;
  }
  if (body.auto_approve !== undefined) out.auto_approve = body.auto_approve === true || body.auto_approve === 'true';
  const open = out.open_at !== undefined ? out.open_at : current.open_at;
  const close = out.close_at !== undefined ? out.close_at : current.close_at;
  if (open != null && close != null && close <= open) errors.push('close must be after open');
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

function phaseOf(s, now) {
  if (s.open_at == null || s.close_at == null) return 'unscheduled';
  if (now < s.open_at) return 'upcoming';
  if (now < s.close_at) return 'live';
  return 'closed';
}

// Rank entries. When the final snapshot exists, rank from final values only.
function rankEntries(entries, s) {
  const useFinal = s.final_taken_at != null;
  const ranked = [];
  const ineligible = [];
  for (const e of entries) {
    if (e.status === 'rejected') continue;
    const mcapUsd = useFinal ? e.final_mcap_usd : e.mcap_usd;
    const mcapQuote = useFinal ? e.final_mcap_quote : e.mcap_quote;
    const err = useFinal ? e.final_error : e.read_error;
    const graduated = useFinal && e.final_graduated != null ? e.final_graduated : e.graduated;
    const row = { entry: e, mcapUsd, mcapQuote, graduated };
    let reason = null;
    if (e.status === 'pending') reason = 'Awaiting review';
    else if (s.open_at != null && e.launch_time != null && e.launch_time < s.open_at) reason = 'Launched before the window opened';
    else if (mcapUsd == null && mcapQuote != null) reason = 'No USD price for the quote asset';
    else if (mcapUsd == null) reason = err ? 'Market cap could not be read' : useFinal ? 'No final reading' : 'Not read yet';
    else if (mcapUsd < (s.min_mcap_usd || 0)) reason = `Below the minimum market cap of $${fmtInt(s.min_mcap_usd)}`;
    if (reason) ineligible.push({ ...row, reason });
    else ranked.push(row);
  }
  ranked.sort((a, b) => b.mcapUsd - a.mcapUsd || a.entry.created_at - b.entry.created_at || a.entry.id - b.entry.id);
  ranked.forEach((r, i) => {
    r.rank = i + 1;
    const share = (s.split || [])[i];
    r.share = share != null && share > 0 ? share : null;
  });
  const order = { 'Awaiting review': 1 };
  ineligible.sort((a, b) => (order[a.reason] || 0) - (order[b.reason] || 0) || (b.mcapUsd || 0) - (a.mcapUsd || 0));
  return { ranked, ineligible, useFinal };
}

function fmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

const HOUR = 3600 * 1000;

// Sparkline points (last 48h) and 24h change from hourly points.
function seriesFor(entryId, points, nowMs, currentUsd) {
  const mine = points.filter((p) => p.entry_id === entryId && p.mcap_usd != null);
  const spark = mine.filter((p) => p.hour >= Math.floor(nowMs / HOUR) - 47).map((p) => p.mcap_usd);
  let change24h = null;
  const target = Math.floor((nowMs - 24 * HOUR) / HOUR);
  let base = null;
  for (const p of mine) if (p.hour <= target) base = p;
  if (base && base.mcap_usd > 0 && currentUsd != null) change24h = (currentUsd / base.mcap_usd - 1) * 100;
  return { spark, change24h };
}

function publicRow(r, points, nowMs) {
  const e = r.entry;
  const { spark, change24h } = seriesFor(e.id, points, nowMs, e.mcap_usd);
  return {
    id: e.id,
    rank: r.rank ?? null,
    share: r.share ?? null,
    mint: e.mint,
    name: e.name,
    symbol: e.symbol,
    x: e.x_handle,
    telegram: e.telegram,
    mcapUsd: r.mcapUsd,
    mcapQuote: r.mcapQuote,
    quoteSymbol: e.quote_symbol || 'SOL',
    graduated: !!r.graduated,
    change24h,
    spark,
    reason: r.reason ?? null,
  };
}

function buildState({ settings: s, entries, points, now }) {
  const { ranked, ineligible, useFinal } = rankEntries(entries, s);
  return {
    contest: {
      name: s.name,
      prizeText: s.prize_text,
      openAt: s.open_at,
      closeAt: s.close_at,
      split: s.split || [],
      minMcapUsd: s.min_mcap_usd || 0,
      rules: s.rules,
    },
    phase: phaseOf(s, now),
    now,
    final: useFinal ? { takenAt: s.final_taken_at } : null,
    entries: ranked.map((r) => publicRow(r, points, now)),
    ineligible: ineligible.map((r) => publicRow(r, points, now)),
    counts: {
      approved: entries.filter((e) => e.status === 'approved').length,
      pending: entries.filter((e) => e.status === 'pending').length,
      ranked: ranked.length,
      placing: ranked.filter((r) => r.share != null).length,
    },
    lastUpdate: s.last_refresh_at,
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Block spreadsheet formula injection from user supplied text.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv(entries, s) {
  const { ranked, ineligible } = rankEntries(entries, s);
  const head = ['rank', 'share_pct', 'coin_name', 'ticker', 'mint', 'payout_wallet', 'x_handle', 'telegram',
    'market_cap_usd', 'market_cap_quote', 'quote', 'graduated', 'source', 'note'];
  const lines = [head.join(',')];
  const src = s.final_taken_at != null ? 'final' : 'live';
  for (const r of [...ranked, ...ineligible]) {
    const e = r.entry;
    lines.push([
      r.rank ?? '', r.share ?? '', e.name, e.symbol, e.mint, e.payout_wallet, e.x_handle, e.telegram,
      r.mcapUsd != null ? r.mcapUsd.toFixed(2) : '', r.mcapQuote != null ? r.mcapQuote.toFixed(6) : '',
      e.quote_symbol || 'SOL', r.graduated ? 'yes' : 'no', src, r.reason || '',
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

module.exports = {
  DEFAULTS,
  normalizeSettings,
  validateSettingsPatch,
  phaseOf,
  rankEntries,
  buildState,
  exportCsv,
  seriesFor,
  csvCell,
  HOUR,
};
