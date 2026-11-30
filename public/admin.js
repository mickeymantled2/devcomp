'use strict';
// Admin page. Token lives in sessionStorage and is sent as the x-admin-token header.
(function () {
  const $ = (id) => document.getElementById(id);
  const KEY = 'souvenir-admin-token';
  let token = sessionStorage.getItem(KEY) || '';
  let data = null;
  let tab = 'pending';

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  const fmtUsd = (n) => (n == null ? 'n/a' : '$' + Math.round(n).toLocaleString('en-US'));
  const fmtTime = (ms) => (ms == null ? 'n/a' : new Date(ms).toLocaleString() + ' (' + new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC)');

  async function api(path, opts = {}) {
    const r = await fetch(path, {
      ...opts,
      headers: { 'content-type': 'application/json', 'x-admin-token': token, ...(opts.headers || {}) },
    });
    if (r.status === 401) {
      signOut('That token was not accepted.');
      throw new Error('unauthorized');
    }
    return r;
  }

  function notice(id, text, ok) {
    const m = $(id);
    m.hidden = !text;
    m.className = 'notice ' + (ok ? 'ok' : 'bad');
    m.textContent = text || '';
  }

  function signOut(msg) {
    token = '';
    sessionStorage.removeItem(KEY);
    $('panel').hidden = true;
    $('login').hidden = false;
    if (msg) notice('login-msg', msg, false);
  }

  async function load() {
    const r = await api('/api/admin/entries');
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      notice('login-msg', j.error || 'Could not load admin data.', false);
      return;
    }
    data = await r.json();
    $('login').hidden = true;
    $('panel').hidden = false;
    renderSnapshot();
    renderEntries();
    fillSettings();
  }

  // ---------- snapshot ----------

  function kv(dl, k, v, cls) {
    dl.appendChild(el('dt', null, k));
    const dd = el('dd', cls || null);
    if (v instanceof Node) dd.appendChild(v);
    else dd.textContent = v;
    dl.appendChild(dd);
  }

  function renderSnapshot() {
    const s = data.settings;
    const snap = data.snapshot;
    const dl = $('snap');
    dl.replaceChildren();
    const phase = s.open_at == null || s.close_at == null ? 'unscheduled' : data.now < s.open_at ? 'upcoming' : data.now < s.close_at ? 'live' : 'closed';
    kv(dl, 'Phase', phase);
    kv(dl, 'Opens', fmtTime(s.open_at));
    kv(dl, 'Closes', fmtTime(s.close_at));
    if (snap.takenAt) {
      kv(dl, 'Final taken', fmtTime(snap.takenAt));
      const late = snap.lateSeconds || 0;
      kv(dl, 'Late by', late ? late + ' seconds after the close' : 'On time (0 seconds)', late > 5 ? 'flag' : null);
      kv(dl, 'Final slot', String(snap.slot || 'n/a'));
    } else {
      kv(dl, 'Final', snap.scheduledFor ? 'Scheduled for ' + fmtTime(snap.scheduledFor) : 'Not scheduled');
    }
    kv(dl, 'Last refresh', fmtTime(s.last_refresh_at));
    kv(dl, 'Refresh every', data.refreshSeconds + ' seconds');
  }

  // ---------- entries ----------

  function renderEntries() {
    const all = data.entries;
    const counts = { pending: 0, approved: 0, rejected: 0 };
    all.forEach((e) => counts[e.status]++);
    $('entry-counts').textContent = `${counts.pending} pending, ${counts.approved} approved, ${counts.rejected} rejected`;
    document.querySelectorAll('#tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tab === tab)));
    const list = all.filter((e) => tab === 'all' || e.status === tab).sort((a, b) => (b.mcap_usd || 0) - (a.mcap_usd || 0));
    $('entries').replaceChildren(...list.map(entryCard));
    $('entries-empty').hidden = list.length > 0;
  }

  function entryCard(e) {
    const li = el('li', 'row');
    const wrap = el('div');
    const head = el('div', 'coin-name');
    head.appendChild(document.createTextNode((e.name || 'Unnamed') + ' '));
    if (e.symbol) head.appendChild(el('span', 'tick', '$' + e.symbol));
    head.appendChild(document.createTextNode(' '));
    head.appendChild(el('span', 'status ' + e.status, e.status));
    wrap.appendChild(head);
    if (e.creator_matches_payout) {
      const f = el('div', null);
      f.appendChild(el('span', 'flag', 'Creator wallet matches payout wallet'));
      wrap.appendChild(f);
    }
    const dl = el('dl', 'kv');
    const a = el('a', null, e.mint);
    a.href = 'https://pump.fun/coin/' + encodeURIComponent(e.mint);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    kv(dl, 'Coin', a);
    kv(dl, 'Payout', e.payout_wallet);
    kv(dl, 'Creator', e.creator || 'unknown');
    kv(dl, 'X', e.x_handle ? '@' + e.x_handle : '');
    kv(dl, 'Telegram', e.telegram ? '@' + e.telegram : '');
    kv(dl, 'Launched', fmtTime(e.launch_time));
    kv(dl, 'Registered', fmtTime(e.created_at));
    kv(dl, 'Live mcap', fmtUsd(e.mcap_usd) + (e.mcap_quote != null ? '  (' + e.mcap_quote.toFixed(4) + ' ' + (e.quote_symbol || 'SOL') + ')' : ''));
    kv(dl, 'State', (e.graduated ? 'graduated' : 'bonding curve') + (e.usd_source ? ', USD via ' + e.usd_source : ''));
    if (e.read_error) kv(dl, 'Read issue', e.read_error);
    if (e.final_at) {
      kv(dl, 'Final mcap', fmtUsd(e.final_mcap_usd) + (e.final_mcap_quote != null ? '  (' + e.final_mcap_quote.toFixed(4) + ' ' + (e.quote_symbol || 'SOL') + ')' : ''));
      if (e.final_error) kv(dl, 'Final issue', e.final_error);
    }
    kv(dl, 'Read at', fmtTime(e.read_at));
    wrap.appendChild(dl);

    const actions = el('div', 'actions');
    for (const [st, label, cls] of [['approved', 'Approve', ''], ['rejected', 'Reject', 'red'], ['pending', 'Back to pending', 'ghost']]) {
      if (e.status === st) continue;
      const b = el('button', 'btn sm ' + cls, label);
      b.type = 'button';
      b.addEventListener('click', () => update(e.id, { status: st }, b));
      actions.appendChild(b);
    }
    wrap.appendChild(actions);

    const edit = el('form', 'inline-edit');
    const n = el('input');
    n.value = e.name || '';
    n.placeholder = 'Name';
    n.maxLength = 64;
    n.setAttribute('aria-label', 'Coin name');
    const t = el('input');
    t.value = e.symbol || '';
    t.placeholder = 'Ticker';
    t.maxLength = 16;
    t.setAttribute('aria-label', 'Ticker');
    const s = el('button', 'btn sm ghost', 'Save');
    s.type = 'submit';
    edit.append(n, t, s);
    edit.addEventListener('submit', (ev) => {
      ev.preventDefault();
      update(e.id, { name: n.value, symbol: t.value }, s);
    });
    wrap.appendChild(edit);
    li.appendChild(wrap);
    return li;
  }

  async function update(id, body, btn) {
    btn.disabled = true;
    try {
      const r = await api('/api/admin/entries/' + id, { method: 'POST', body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Update failed');
      await load();
    } catch (e) {
      if (e.message !== 'unauthorized') alert(e.message);
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- settings ----------

  function toLocalInput(ms) {
    if (ms == null) return '';
    const d = new Date(ms);
    const off = d.getTimezoneOffset() * 60000;
    return new Date(ms - off).toISOString().slice(0, 19);
  }

  function fillSettings() {
    const s = data.settings;
    const f = $('settings-form');
    f.elements.name.value = s.name || '';
    f.prize_text.value = s.prize_text || '';
    f.open_at.value = toLocalInput(s.open_at);
    f.close_at.value = toLocalInput(s.close_at);
    f.split.value = (s.split || []).join(', ');
    f.min_mcap_usd.value = s.min_mcap_usd || 0;
    f.rules.value = s.rules || '';
    f.auto_approve.value = s.auto_approve ? 'true' : 'false';
    updateHints();
  }

  function updateHints() {
    const f = $('settings-form');
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const o = f.open_at.value ? new Date(f.open_at.value).toISOString() : 'not set';
    const c = f.close_at.value ? new Date(f.close_at.value).toISOString() : 'not set';
    $('tz-hint').textContent = `Time zone ${tz}. In UTC: opens ${o}, closes ${c}.`;
    const nums = f.split.value.split(/[\s,]+/).filter(Boolean).map(Number);
    const sum = nums.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    $('split-sum').textContent = nums.length ? `${nums.length} places, total ${+sum.toFixed(4)}%` : 'Empty: no places are paid until you set a split.';
  }

  $('settings-form').addEventListener('input', updateHints);
  $('settings-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    const body = {
      name: f.elements.name.value,
      prize_text: f.prize_text.value,
      open_at: f.open_at.value ? new Date(f.open_at.value).toISOString() : null,
      close_at: f.close_at.value ? new Date(f.close_at.value).toISOString() : null,
      split: f.split.value.split(/[\s,]+/).filter(Boolean),
      min_mcap_usd: f.min_mcap_usd.value || 0,
      rules: f.rules.value,
      auto_approve: f.auto_approve.value === 'true',
    };
    try {
      const r = await api('/api/admin/settings', { method: 'POST', body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) return notice('set-msg', j.error || 'Could not save.', false);
      notice('set-msg', 'Saved.', true);
      await load();
    } catch (e) {
      if (e.message !== 'unauthorized') notice('set-msg', e.message, false);
    }
  });

  // ---------- actions ----------

  $('btn-refresh').addEventListener('click', async (ev) => {
    const b = ev.currentTarget;
    b.disabled = true;
    notice('act-msg', 'Reading chain...', true);
    try {
      const r = await api('/api/admin/refresh', { method: 'POST', body: '{}' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Refresh failed');
      notice('act-msg', `Read ${j.result.ok} coins (${j.result.failed} failed) in ${j.result.rpcCalls} RPC batches at slot ${j.result.slot}.`, true);
      await load();
    } catch (e) {
      if (e.message !== 'unauthorized') notice('act-msg', e.message, false);
    } finally {
      b.disabled = false;
    }
  });

  $('btn-export').addEventListener('click', async () => {
    try {
      const r = await api('/api/admin/export.csv');
      if (!r.ok) throw new Error('Export failed');
      const blob = await r.blob();
      const a = el('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'souvenir-dev-contest-results.csv';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
      }, 1000);
    } catch (e) {
      if (e.message !== 'unauthorized') notice('act-msg', e.message, false);
    }
  });

  $('btn-reopen').addEventListener('click', async (ev) => {
    if (!confirm('Discard the final snapshot? Final market caps will be cleared.')) return;
    const b = ev.currentTarget;
    b.disabled = true;
    try {
      const r = await api('/api/admin/reopen', { method: 'POST', body: '{}' });
      if (!r.ok) throw new Error('Could not discard');
      notice('act-msg', 'Final snapshot discarded.', true);
      await load();
    } catch (e) {
      if (e.message !== 'unauthorized') notice('act-msg', e.message, false);
    } finally {
      b.disabled = false;
    }
  });

  $('tabs').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-tab]');
    if (!b) return;
    tab = b.dataset.tab;
    renderEntries();
  });

  $('login-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    token = ev.target.token.value.trim();
    sessionStorage.setItem(KEY, token);
    notice('login-msg', '', false);
    load().catch(() => {});
  });
  $('logout').addEventListener('click', () => signOut());

  if (token) load().catch(() => {});
})();
