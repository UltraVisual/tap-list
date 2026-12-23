const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');
const db = require('./db');
const tenants = require('./tenants');
const auth = require('./auth');
const adminRoutes = require('./routes/admin');
const apiRoutes = require('./routes/api');
const authRoutes = require('./routes/auth');
const signupRoutes = require('./routes/signup');

const app = express();

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use('/public', express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('/sw.js') || filePath.endsWith('\\sw.js')) {
      res.setHeader('Service-Worker-Allowed', '/');
    }
  },
}));

// ---------- Token-redeeming routes (no tenant required from URL) ----------
// The signup/reset handlers look up the tenant via the one-time token in the
// URL, so they MUST run before attachTenant (which would otherwise 503 when
// multiple tenants exist and no default is configured).
app.use('/', signupRoutes);

// ---------- Tenant resolution ----------
const EXPLICIT_DEFAULT_SLUG = process.env.DEFAULT_TENANT_SLUG || '';
let resolvedDefaultSlug = EXPLICIT_DEFAULT_SLUG || null;
let resolvedDefaultCheckedAt = 0;
const DEFAULT_SLUG_TTL_MS = 60 * 1000;

async function resolveDefaultSlug() {
  if (EXPLICIT_DEFAULT_SLUG) return EXPLICIT_DEFAULT_SLUG;
  if (resolvedDefaultSlug && Date.now() - resolvedDefaultCheckedAt < DEFAULT_SLUG_TTL_MS) {
    return resolvedDefaultSlug;
  }
  const all = await tenants.listTenants();
  resolvedDefaultCheckedAt = Date.now();
  resolvedDefaultSlug = all.length === 1 ? all[0].slug : null;
  return resolvedDefaultSlug;
}

async function attachTenant(req, res, next) {
  try {
    const match = req.originalUrl.match(/^\/t\/([a-z0-9_-]+)(\/|$|\?)/i);
    const slug = match ? match[1] : await resolveDefaultSlug();

    if (!slug) {
      return res.status(503).send(
        'No default tenant configured. Run: npm run tenants -- migrate --email ... --name ... --password ...'
      );
    }

    const tenant = await tenants.getTenantBySlug(slug);
    if (!tenant) {
      return res.status(404).send(`Unknown tenant: ${slug}`);
    }

    req.tenant = tenant;
    req.tenantSlug = tenant.slug;
    req.tenantPrefix = match ? `/t/${tenant.slug}` : '';
    res.locals.tenant = tenant;
    res.locals.tenantSlug = tenant.slug;
    res.locals.tenantPrefix = req.tenantPrefix;
    next();
  } catch (err) {
    next(err);
  }
}

app.use(attachTenant);

// Make settings + session available to all templates
app.use(async (req, res, next) => {
  try {
    res.locals.settings = await db.getSettings(req.tenantSlug);
    res.locals.baseUrl = process.env.BASE_URL || '';
    next();
  } catch (err) {
    next(err);
  }
});
app.use(auth.attachSession);

// ---------- Handlers ----------
async function renderDisplay(req, res, next) {
  try {
    const beers = await db.getOnTapBeers(req.tenantSlug);
    res.render('display', { beers });
  } catch (err) { next(err); }
}

async function renderPour(req, res, next) {
  try {
    const beers = await db.getOnTapBeers(req.tenantSlug);
    res.render('pour', { beers });
  } catch (err) { next(err); }
}

// ---------- Routes: tenant-scoped ----------
app.get('/t/:slug', renderDisplay);
app.get('/t/:slug/pour', renderPour);
app.use('/t/:slug/admin', authRoutes);                          // login, logout, forgot
app.use('/t/:slug/admin', auth.requireAuth, adminRoutes);       // everything else
app.use('/t/:slug/api', apiRoutes);

// ---------- Routes: legacy single-tenant (keeps the Pi kiosk working) ----------
app.get('/', renderDisplay);
app.get('/pour', renderPour);
app.use('/admin', authRoutes);
app.use('/admin', auth.requireAuth, adminRoutes);
app.use('/api', apiRoutes);

// Export app for Lambda handler
module.exports = app;

// Start server only when run directly (not imported by Lambda)
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Tap List running at http://localhost:${PORT}`);
    console.log(`Default tenant slug: ${EXPLICIT_DEFAULT_SLUG || '(auto-resolved from tenants table)'}`);
  });
}
