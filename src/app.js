'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { buildState, exportCsv, validateSettingsPatch, normalizeSettings } = require('./contest');
const { validateRegistration } = require('./engine');

function safeEqual(a, b) {
  // Hash both sides so lengths match and timingSafeEqual can compare in constant time.
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function createApp({ db, engine, adminToken, registerLimit = { windowMs: 15 * 60 * 1000, limit: 8 }, trustProxy = 1, now = () => Date.now() }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use(express.json({ limit: '32kb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );
    next();
  });

  app.get('/healthz', async (req, res) => {
    try {
      await db.q('SELECT 1');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  // ---------- public ----------

  const stateLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
  app.get('/api/state', stateLimiter, async (req, res, next) => {
    try {
      const settings = await engine.settings();
      const entries = await db.listEntries();
      const t = now();
      const points = await db.pointsSince(Math.floor((t - 49 * 3600 * 1000) / 3600000));
      res.set('Cache-Control', 'no-store');
      res.json(buildState({ settings, entries, points, now: t }));
    } catch (e) {
      next(e);
    }
  });

  const registerLimiter = rateLimit({
    ...registerLimit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many registration attempts. Please wait a few minutes and try again.' },
  });
  app.post('/api/register', registerLimiter, async (req, res, next) => {
    const body = req.body || {};
    // Honeypot: real visitors never see or fill this field.
    if (body.website) return res.status(201).json({ ok: true, status: 'pending' });
    const v = validateRegistration(body);
    if (!v.ok) return res.status(400).json({ error: 'Please fix the highlighted fields.', fields: v.errors });
    try {
      const entry = await engine.register(v.value);
      res.status(201).json({ ok: true, id: entry.id, status: entry.status, name: entry.name, symbol: entry.symbol });
    } catch (e) {
      const map = { DUPLICATE: 409, CLOSED: 403, NOT_OPEN: 403, NOT_PUMP: 400, MAYHEM: 400, TOO_EARLY: 400, LAUNCH_UNKNOWN: 400, RPC_DOWN: 503 };
      if (map[e.code]) return res.status(map[e.code]).json({ error: e.message, code: e.code });
      next(e);
    }
  });

  // ---------- admin ----------

  const adminLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false });
  const requireAdmin = (req, res, next) => {
    if (!adminToken) return res.status(503).json({ error: 'ADMIN_TOKEN is not configured.' });
    const given = req.get('x-admin-token') || '';
    if (!given || !safeEqual(given, adminToken)) return res.status(401).json({ error: 'Invalid admin token.' });
    next();
  };
  app.use('/api/admin', adminLimiter, requireAdmin);

  app.get('/api/admin/entries', async (req, res, next) => {
    try {
      const settings = await engine.settings();
      const entries = (await db.listEntries()).map((e) => ({
        ...e,
        creator_matches_payout: !!e.creator && e.creator === e.payout_wallet,
      }));
      res.set('Cache-Control', 'no-store');
      res.json({
        settings,
        entries,
        snapshot: {
          takenAt: settings.final_taken_at,
          lateSeconds: settings.final_late_seconds,
          slot: settings.final_slot,
          scheduledFor: engine.scheduledFor,
        },
        refreshSeconds: engine.refreshSeconds,
        now: now(),
      });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/admin/entries/:id', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id.' });
      const e = await db.getEntry(id);
      if (!e) return res.status(404).json({ error: 'Entry not found.' });
      const b = req.body || {};
      const patch = {};
      if (b.status !== undefined) {
        if (!['pending', 'approved', 'rejected'].includes(b.status)) return res.status(400).json({ error: 'Bad status.' });
        patch.status = b.status;
      }
      for (const [k, max] of [['name', 64], ['symbol', 16]]) {
        if (b[k] !== undefined) {
          const v = String(b[k] ?? '').trim();
          if (v.length > max) return res.status(400).json({ error: `${k} is too long (max ${max}).` });
          patch[k] = v || null;
        }
      }
      res.json({ ok: true, entry: await db.updateEntry(id, patch) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/settings', async (req, res, next) => {
    try {
      const current = normalizeSettings(await db.getSettingsRaw());
      const v = validateSettingsPatch(req.body || {}, current);
      if (!v.ok) return res.status(400).json({ error: v.errors.join('. '), errors: v.errors });
      await db.setSettings(v.value);
      await engine.checkClose();
      res.json({ ok: true, settings: await engine.settings() });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/admin/refresh', async (req, res, next) => {
    try {
      if (!engine.rpc) return res.status(503).json({ error: 'RPC_URL is not configured.' });
      res.json({ ok: true, result: await engine.refresh() });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/admin/reopen', async (req, res, next) => {
    try {
      await engine.discardFinal();
      res.json({ ok: true, settings: await engine.settings() });
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/admin/export.csv', async (req, res, next) => {
    try {
      const settings = await engine.settings();
      const csv = exportCsv(await db.listEntries(), settings);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="souvenir-dev-contest-results.csv"');
      res.set('Cache-Control', 'no-store');
      res.send(csv);
    } catch (e) {
      next(e);
    }
  });

  // ---------- pages ----------

  const pub = path.join(__dirname, '..', 'public');
  app.get('/admin', (req, res) => res.sendFile(path.join(pub, 'admin.html')));
  app.use(express.static(pub, { index: 'index.html', maxAge: 0 }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });
  return app;
}

module.exports = { createApp, safeEqual };
