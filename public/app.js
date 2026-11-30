'use strict';
// Public page. Every user supplied value is rendered with textContent.
(function () {
  const $ = (id) => document.getElementById(id);
  const POLL_MS = 30000;
  let state = null;
  let clockSkew = 0; // server now minus local now

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function fmtUsd(n) {
    if (n == null || !isFinite(n)) return 'n/a';
    const a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + n.toFixed(0);
  }
  function fmtQuote(n, sym) {
    if (n == null || !isFinite(n)) return '';
    const d = n >= 100 ? 0 : n >= 1 ? 2 : 4;
    return n.toLocaleString('en-US', { maximumFractionDigits: d }) + ' ' + (sym || '');
  }
  function fmtPct(n) {
    if (n == null || !isFinite(n)) return '';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }
  function shortAddr(a) {
    return a ? a.slice(0, 4) + '...' + a.slice(-4) : '';
  }
  function fmtDate(ms) {
    if (ms == null) return '';
    const d = new Date(ms);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
  }
  function fmtUtc(ms) {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
  const pad = (n) => String(n).padStart(2, '0');

  // ---------- countdown ----------

  function tick() {
    if (!state) return;
    const now = Date.now() + clockSkew;
    const c = state.contest;
    let target = null;
    let label = '';
    if (state.phase === 'unscheduled' || c.openAt == null || c.closeAt == null) {
      label = 'Dates coming soon';
    } else if (now < c.openAt) {
      target = c.openAt;
      label = 'Window opens in';
    } else if (now < c.closeAt) {
      target = c.closeAt;
      label = 'Window closes in';
    }
    $('cd-label').textContent = label || (state.final ? 'Window closed' : 'Window closed, final reading in progress');
    if (target) {
      const ms = Math.max(0, target - now);
      const s = Math.floor(ms / 1000);
      $('cd-d').textContent = pad(Math.floor(s / 86400));
      $('cd-h').textContent = pad(Math.floor((s % 86400) / 3600));
      $('cd-m').textContent = pad(Math.floor((s % 3600) / 60));
      $('cd-s').textContent = pad(s % 60);
      $('cd-grid').hidden = false;
      $('cd-final').hidden = true;
      $('cd-date').textContent = fmtDate(target);
      if (ms === 0) poll();
    } else {
      $('cd-grid').hidden = true;
      const closed = c.closeAt != null && now >= c.closeAt;
      $('cd-final').hidden = !closed;
      $('cd-final').textContent = state.final ? 'Results are final' : 'Tallying results';
      $('cd-date').textContent = closed ? 'Closed ' + fmtDate(c.closeAt) : '';
    }
  }

  // ---------- rendering ----------

  function sparkline(values) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 100 30');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('spark');
    const v = (values || []).filter((x) => x != null && isFinite(x));
    if (v.length >= 2) {
      const min = Math.min(...v);
      const max = Math.max(...v);
      const span = max - min || 1;
      const d = v
        .map((y, i) => (i ? 'L' : 'M') + ((i / (v.length - 1)) * 98 + 1).toFixed(2) + ' ' + (28 - ((y - min) / span) * 26).toFixed(2))
        .join(' ');
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      p.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.appendChild(p);
      svg.classList.add(v[v.length - 1] >= v[0] ? 'up' : 'down');
    }
    return svg;
  }

  function copyButton(addr) {
    const b = el('button', 'ca', shortAddr(addr));
    b.type = 'button';
    b.title = 'Copy contract address';
    b.setAttribute('aria-label', 'Copy contract address ' + addr);
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(addr);
      } catch {
        const t = el('textarea');
        t.value = addr;
        document.body.appendChild(t);
        t.select();
        document.execCommand('copy');
        t.remove();
      }
      b.textContent = 'Copied';
      b.classList.add('copied');
      setTimeout(() => {
        b.textContent = shortAddr(addr);
        b.classList.remove('copied');
      }, 1400);
    });
    return b;
  }

  function link(href, text) {
    const a = el('a', 'handle', text);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer nofollow';
    return a;
  }

  function row(e, out) {
    const li = el('li', 'row' + (out ? ' out' : ''));

    const stamp = el('div', 'stamp ' + (e.rank ? (e.rank <= 3 ? 'r' + e.rank : '') : 'none'));
    const inner = el('div', 'stamp-inner');
    inner.appendChild(el('div', 'stamp-num', e.rank ? String(e.rank) : '-'));
    inner.appendChild(el('div', 'stamp-sub', e.rank ? 'place' : 'unplaced'));
    stamp.appendChild(inner);
    stamp.setAttribute('aria-label', e.rank ? 'Rank ' + e.rank : 'Not placing');
    li.appendChild(stamp);

    const coin = el('div', 'coin');
    const name = el('div', 'coin-name');
    name.appendChild(document.createTextNode(e.name || 'Unnamed coin'));
    if (e.symbol) name.appendChild(el('span', 'tick', '$' + e.symbol));
    coin.appendChild(name);
    const meta = el('div', 'meta');
    meta.appendChild(copyButton(e.mint));
    if (e.x) meta.appendChild(link('https://x.com/' + encodeURIComponent(e.x), '@' + e.x));
    else if (e.telegram) meta.appendChild(link('https://t.me/' + encodeURIComponent(e.telegram), 'tg/' + e.telegram));
    meta.appendChild(el('span', 'chip ' + (e.graduated ? 'grad' : 'curve'), e.graduated ? 'Graduated' : 'Bonding curve'));
    coin.appendChild(meta);
    li.appendChild(coin);

    const sc = el('div', 'spark-cell');
    sc.appendChild(sparkline(e.spark));
    if (e.change24h != null) {
      const c = el('span', 'chg ' + (e.change24h >= 0 ? 'up' : 'down'), fmtPct(e.change24h));
      c.title = '24h change';
      sc.appendChild(c);
    }
    li.appendChild(sc);

    const nums = el('div', 'nums');
    nums.appendChild(el('div', 'mcap', e.mcapUsd != null ? fmtUsd(e.mcapUsd) : 'No USD price'));
    if (e.mcapQuote != null) nums.appendChild(el('div', 'mcap-q', fmtQuote(e.mcapQuote, e.quoteSymbol)));
    li.appendChild(nums);

    if (out && e.reason) {
      li.appendChild(el('div', 'reason', e.reason));
    } else if (e.share != null) {
      const sh = el('div', 'share');
      sh.appendChild(el('span', null, 'Prize share'));
      const b = el('b', null, e.share + '% of pool');
      sh.appendChild(b);
      li.appendChild(sh);
    }
    return li;
  }

  function render() {
    const s = state;
    const c = s.contest;
    document.title = c.name;
    $('contest-name').textContent = c.name;
    $('prize-text').textContent = c.prizeText || '';

    const pm = $('postmark');
    pm.replaceChildren();
    if (c.openAt && c.closeAt) {
      pm.appendChild(el('div', null, 'SOUVENIR'));
      pm.appendChild(el('div', null, new Date(c.openAt).toISOString().slice(5, 10).replace('-', '.')));
      pm.appendChild(el('div', null, 'to'));
      pm.appendChild(el('div', null, new Date(c.closeAt).toISOString().slice(5, 10).replace('-', '.')));
    }

    const st = $('stats');
    st.replaceChildren();
    const stat = (label, val) => {
      const sp = el('span', null, label + ' ');
      sp.appendChild(el('b', null, val));
      st.appendChild(sp);
    };
    stat('Entries', String(s.counts.approved));
    stat('Placing spots', String((c.split || []).filter((x) => x > 0).length || 'TBA'));
    if (c.minMcapUsd > 0) stat('Min market cap', fmtUsd(c.minMcapUsd));
    if (c.openAt && c.closeAt) stat('Window', fmtUtc(c.openAt) + ' to ' + fmtUtc(c.closeAt));

    $('updated').textContent = s.final ? 'Final reading ' + fmtDate(s.final.takenAt) : s.lastUpdate ? 'Updated ' + fmtDate(s.lastUpdate) : '';
    $('board-note').textContent = s.final
      ? 'Ranked by market cap at the close of the window. These results are final.'
      : 'Live ranking by market cap. Final places are set by an onchain reading at the exact close.';

    const board = $('board');
    board.replaceChildren(...s.entries.map((e) => row(e, false)));
    $('board-empty').hidden = s.entries.length > 0;

    const out = $('out');
    out.replaceChildren(...s.ineligible.map((e) => row(e, true)));
    $('out-wrap').hidden = s.ineligible.length === 0;

    const rl = $('rules-list');
    rl.replaceChildren(
      ...String(c.rules || '')
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => el('li', null, x))
    );

    const split = (c.split || []).filter((x) => x > 0);
    const body = $('split-body');
    body.replaceChildren(
      ...split.map((p, i) => {
        const tr = el('tr');
        tr.appendChild(el('td', null, ordinal(i + 1)));
        tr.appendChild(el('td', null, p + '%'));
        return tr;
      })
    );
    $('split-table').hidden = split.length === 0;
    $('split-note').textContent = split.length
      ? 'Percentages of the prize pool by final place.' + (c.minMcapUsd > 0 ? ' A coin must reach ' + fmtUsd(c.minMcapUsd) + ' to place.' : '')
      : 'The prize split will be announced before the window opens.';

    const closed = c.closeAt != null && Date.now() + clockSkew >= c.closeAt;
    $('reg-btn').disabled = closed;
    $('reg-btn').textContent = closed ? 'Registration closed' : 'Submit entry';
    tick();
  }

  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  async function poll() {
    try {
      const r = await fetch('/api/state', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      state = await r.json();
      clockSkew = state.now - Date.now();
      render();
    } catch (e) {
      if (!state) $('cd-label').textContent = 'Could not load the contest. Retrying.';
    }
  }

  // ---------- registration ----------

  const form = $('reg-form');
  function setErrors(fields) {
    form.querySelectorAll('[data-f]').forEach((f) => {
      const k = f.getAttribute('data-f');
      const msg = (fields && fields[k]) || '';
      f.classList.toggle('bad', !!msg);
      const e = f.querySelector('.err');
      if (e) e.textContent = msg;
    });
  }
  function notice(text, ok) {
    const m = $('reg-msg');
    m.hidden = false;
    m.className = 'notice ' + (ok ? 'ok' : 'bad');
    m.textContent = text;
  }

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    const body = {};
    for (const [k, v] of fd.entries()) body[k] = String(v).trim();
    const fields = {};
    if (!body.mint) fields.mint = 'Enter the coin contract address.';
    if (!body.payout_wallet) fields.payout_wallet = 'Enter your payout wallet.';
    if (!body.x_handle && !body.telegram) fields.contact = 'Add an X handle or a Telegram username.';
    setErrors(fields);
    if (Object.keys(fields).length) return;
    const btn = $('reg-btn');
    btn.disabled = true;
    btn.textContent = 'Reading chain...';
    try {
      const r = await fetch('/api/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        form.reset();
        notice(
          j.status === 'approved'
            ? 'Entry accepted. Your coin is on the leaderboard.'
            : 'Entry received. It will appear on the leaderboard once it is reviewed.',
          true
        );
        poll();
      } else {
        setErrors(j.fields || {});
        notice(j.error || 'Something went wrong. Please try again.', false);
      }
    } catch {
      notice('Network error. Please try again.', false);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Submit entry';
    }
  });

  poll();
  setInterval(poll, POLL_MS);
  setInterval(tick, 1000);
})();
