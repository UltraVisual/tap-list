const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { uploadFile } = require('../s3');

const router = express.Router();

// Use memory storage — files go straight to S3, never touch disk
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp|svg/;
    const ext = allowed.test(
      require('path').extname(file.originalname).toLowerCase()
    );
    const mime = allowed.test(file.mimetype);
    cb(null, ext || mime);
  },
  limits: { fileSize: 10 * 1024 * 1024 },
});

// ---------- Admin dashboard ----------
router.get('/', async (req, res) => {
  const active = await db.getOnTapBeers(req.tenantSlug);
  const drafts = await db.getDraftBeers(req.tenantSlug);
  const beers = await db.getAllActiveBeers(req.tenantSlug);
  res.render('admin/index', { beers, drafts, active });
});

// ---------- Logs viewer ----------
router.get('/logs', async (req, res) => {
  const filter = (req.query.type || '').toString();
  const limit = Math.min(parseInt(req.query.limit) || 200, 500);
  const all = await db.getRecentLogs(req.tenantSlug, 500);
  const logs = filter ? all.filter(l => l.type === filter) : all;
  res.render('admin/logs', { logs: logs.slice(0, limit), filter });
});

// ---------- Add beer form ----------
router.get('/beers/new', (req, res) => {
  res.render('admin/beer-form', { beer: null });
});

// ---------- Edit beer form ----------
router.get('/beers/:id/edit', async (req, res) => {
  const beer = await db.getBeerById(req.tenantSlug, req.params.id);
  if (!beer) return res.redirect(req.tenantPrefix + '/admin');
  res.render('admin/beer-form', { beer });
});

// ---------- Create beer ----------
router.post('/beers', upload.single('image'), async (req, res) => {
  const { tap_number, name, description, abv, style, brewery, is_draft, is_coming_soon, pints_total, pints_remaining } = req.body;
  let image_path = '';
  if (req.file) {
    image_path = await uploadFile(req.tenantSlug, req.file.buffer, req.file.originalname, 'beers');
  }
  const total = parseFloat(pints_total) || 38;
  const remaining = Math.min(parseFloat(pints_remaining) || total, total);

  await db.createBeer(req.tenantSlug, {
    tap_number: parseInt(tap_number) || 0,
    name: name || 'Untitled',
    description: description || '',
    abv: parseFloat(abv) || 0,
    style: style || '',
    brewery: brewery || '',
    image_path,
    is_draft: is_draft === 'on' || is_draft === '1' ? 1 : 0,
    is_coming_soon: is_coming_soon === 'on' || is_coming_soon === '1' ? 1 : 0,
    pints_remaining: remaining,
    pints_total: total,
  });

  res.redirect(req.tenantPrefix + '/admin');
});

// ---------- Update beer ----------
router.post('/beers/:id', upload.single('image'), async (req, res) => {
  const beer = await db.getBeerById(req.tenantSlug, req.params.id);
  if (!beer) return res.redirect(req.tenantPrefix + '/admin');

  const { tap_number, name, description, abv, style, brewery, is_draft, is_coming_soon, pints_total, pints_remaining } = req.body;
  let image_path = beer.image_path;
  if (req.file) {
    image_path = await uploadFile(req.tenantSlug, req.file.buffer, req.file.originalname, 'beers');
  }
  const total = parseFloat(pints_total) || beer.pints_total;
  const remaining = Math.min(Math.max(0, parseFloat(pints_remaining) || beer.pints_remaining), total);

  await db.updateBeer(req.tenantSlug, req.params.id, {
    tap_number: parseInt(tap_number) || 0,
    name: name || 'Untitled',
    description: description || '',
    abv: parseFloat(abv) || 0,
    style: style || '',
    brewery: brewery || '',
    image_path,
    is_draft: is_draft === 'on' || is_draft === '1' ? 1 : 0,
    is_coming_soon: is_coming_soon === 'on' || is_coming_soon === '1' ? 1 : 0,
    pints_remaining: remaining,
    pints_total: total,
  });

  res.redirect(req.tenantPrefix + '/admin');
});

// ---------- Delete beer (soft) ----------
router.post('/beers/:id/delete', async (req, res) => {
  await db.updateBeer(req.tenantSlug, req.params.id, { is_active: 0 });
  res.redirect(req.tenantPrefix + '/admin');
});

// ---------- Activate a draft (put it on tap) ----------
router.post('/beers/:id/activate', async (req, res) => {
  const beer = await db.getBeerById(req.tenantSlug, req.params.id);
  if (!beer) return res.redirect(req.tenantPrefix + '/admin');
  await db.updateBeer(req.tenantSlug, req.params.id, {
    is_draft: 0,
    is_coming_soon: 0,
    pints_remaining: beer.pints_total,
  });
  res.redirect(req.tenantPrefix + '/admin');
});

// ---------- Move to draft ----------
router.post('/beers/:id/to-draft', async (req, res) => {
  await db.updateBeer(req.tenantSlug, req.params.id, { is_draft: 1 });
  res.redirect(req.tenantPrefix + '/admin');
});

// ---------- Settings ----------
router.get('/settings', (req, res) => {
  res.render('admin/settings');
});

const VALID_THEMES = ['dark', 'light', 'chalkboard', 'copper', 'neon'];

router.post('/settings', upload.single('logo'), async (req, res) => {
  const { taproom_name, theme, pour_pin, clear_pour_pin } = req.body;

  if (taproom_name !== undefined) {
    await db.putSetting(req.tenantSlug, 'taproom_name', taproom_name);
  }

  if (theme && VALID_THEMES.includes(theme)) {
    await db.putSetting(req.tenantSlug, 'theme', theme);
  }

  if (req.file) {
    const logoPath = await uploadFile(req.tenantSlug, req.file.buffer, req.file.originalname, 'logo');
    await db.putSetting(req.tenantSlug, 'logo_path', logoPath);
  }

  // Pour PIN: either clearing, or setting a new 4–8 digit numeric PIN.
  if (clear_pour_pin === 'on' || clear_pour_pin === '1') {
    await db.putSetting(req.tenantSlug, 'pour_pin_hash', '');
  } else if (pour_pin && String(pour_pin).trim()) {
    const raw = String(pour_pin).trim();
    if (!/^\d{4,8}$/.test(raw)) {
      // Keep it simple: ignore invalid PINs rather than erroring.
      return res.redirect(req.tenantPrefix + '/admin/settings?pin_error=1');
    }
    const hash = await bcrypt.hash(raw, 10);
    await db.putSetting(req.tenantSlug, 'pour_pin_hash', hash);
  }

  res.redirect(req.tenantPrefix + '/admin/settings');
});

module.exports = router;
