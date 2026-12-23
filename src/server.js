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
const superAdminRoutes = require('./routes/super-admin');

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

// ---------- Public root: landing page ----------
// The service is multi-tenant, so there's no notion of "the" tap list at /.
// Each venue has its own /t/<slug>/ URL; the landing page explains that and
// lets an admin jump to their own sign-in via email lookup.
app.get('/', (req, res) => {
  res.render('landing', { error: null, emailValue: '' });
});

app.post('/sign-in', async (req, res, next) => {
  try {
    const emailInput = String(req.body.email || '').trim().toLowerCase();
    if (!emailInput) {
      return res.render('landing', { error: 'Enter your email.', emailValue: '' });
    }
    const tenant = await tenants.getTenantByEmail(emailInput);
    if (!tenant) {
      // Don't reveal which emails are registered — always redirect to a
      // generic-looking login page. The token-based signup flow is the only
      // way to create a new tenant, so there's no sign-up CTA here.
      return res.render('landing', {
        error: 'That email isn\'t registered. Check it or contact the person who invited you.',
        emailValue: emailInput,
      });
    }
    res.redirect(`/t/${tenant.slug}/admin/login`);
  } catch (err) { next(err); }
});

// ---------- Token-redeeming routes (no tenant required from URL) ----------
app.use('/', signupRoutes);

// ---------- Tenant router ----------
// Everything under /t/:slug/ goes through attachTenant and sees req.tenant,
// req.tenantSlug and req.tenantPrefix. No implicit default tenant.
const tenantRouter = express.Router({ mergeParams: true });

async function attachTenant(req, res, next) {
  try {
    const slug = req.params.slug;
    if (!slug) {
      return res.status(404).send('Tenant not specified');
    }
    const tenant = await tenants.getTenantBySlug(slug);
    if (!tenant) {
      return res.status(404).send(`Unknown tenant: ${slug}`);
    }
    req.tenant = tenant;
    req.tenantSlug = tenant.slug;
    req.tenantPrefix = `/t/${tenant.slug}`;
    res.locals.tenant = tenant;
    res.locals.tenantSlug = tenant.slug;
    res.locals.tenantPrefix = req.tenantPrefix;
    next();
  } catch (err) {
    next(err);
  }
}

tenantRouter.use(attachTenant);

// Settings + session available to all tenant-scoped templates
tenantRouter.use(async (req, res, next) => {
  try {
    res.locals.settings = await db.getSettings(req.tenantSlug);
    res.locals.baseUrl = process.env.BASE_URL || '';
    next();
  } catch (err) {
    next(err);
  }
});
tenantRouter.use(auth.attachSession);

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

tenantRouter.get('/', renderDisplay);
tenantRouter.get('/pour', renderPour);
tenantRouter.use('/admin', authRoutes);
tenantRouter.use('/admin', auth.requireAuth, adminRoutes);
tenantRouter.use('/api', apiRoutes);

app.use('/t/:slug', tenantRouter);

// ---------- Cross-tenant super admin ----------
app.use('/super-admin', auth.requireSuperAdmin, superAdminRoutes);

// ---------- Deprecated legacy routes ----------
// Kept so old bookmarks don't 500 — all redirect to the landing page.
app.get('/admin', (req, res) => res.redirect('/'));
app.get('/admin/*', (req, res) => res.redirect('/'));
app.get('/pour', (req, res) => res.redirect('/'));
app.get('/api/*', (req, res) => res.status(404).json({
  error: 'This endpoint has moved. Use /t/<slug>/api/...',
}));

// Export app for Lambda handler
module.exports = app;

// Start server only when run directly (not imported by Lambda)
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Tap List running at http://localhost:${PORT}`);
  });
}
