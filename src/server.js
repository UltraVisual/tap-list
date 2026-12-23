const express = require('express');
const path = require('path');
const db = require('./db');
const tenants = require('./tenants');
const adminRoutes = require('./routes/admin');
const apiRoutes = require('./routes/api');

const app = express();

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/public', express.static(path.join(__dirname, '..', 'public')));

// ---------- Tenant resolution ----------
// A URL that begins with /t/:slug names the tenant explicitly. Everything
// else (/, /admin, /api, /pour — the legacy routes the Pi kiosk uses) is
// resolved to a default tenant. The default is:
//   1. process.env.DEFAULT_TENANT_SLUG if set, else
//   2. the only tenant row, if the tenants table has exactly one.
// This means freshly running `npm run tenants -- migrate ...` is enough to
// bring the display back online with no env/CDK changes.

const EXPLICIT_DEFAULT_SLUG = process.env.DEFAULT_TENANT_SLUG || '';
let resolvedDefaultSlug = EXPLICIT_DEFAULT_SLUG || null;
let resolvedDefaultCheckedAt = 0;
const DEFAULT_SLUG_TTL_MS = 60 * 1000;   // re-check once a minute if unset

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

// Make settings available to all templates
app.use(async (req, res, next) => {
  try {
    res.locals.settings = await db.getSettings(req.tenantSlug);
    res.locals.baseUrl = process.env.BASE_URL || '';
    next();
  } catch (err) {
    next(err);
  }
});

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

// ---------- Legacy single-tenant routes (keep the Pi kiosk working) ----------
app.get('/', renderDisplay);
app.get('/pour', renderPour);
app.use('/admin', adminRoutes);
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
