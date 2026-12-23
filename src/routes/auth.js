// Login / logout / forgot-password routes. Mounted at both /t/:slug/admin and
// /admin — attachTenant has already resolved req.tenantSlug by the time any
// of these fire.

const express = require('express');
const tenants = require('../tenants');
const auth = require('../auth');
const email = require('../email');

const router = express.Router();

// ---------- GET /login ----------
router.get('/login', async (req, res) => {
  res.render('auth/login', {
    error: null,
    emailValue: '',
    next: req.query.next || '',
  });
});

// ---------- POST /login ----------
router.post('/login', async (req, res, next) => {
  try {
    const emailInput = String(req.body.email || '').trim().toLowerCase();
    const passwordInput = String(req.body.password || '');
    const nextUrl = String(req.body.next || '').trim();

    const tenant = await tenants.verifyCredentials(emailInput, passwordInput);
    if (!tenant) {
      return res.status(401).render('auth/login', {
        error: 'That email or password isn\'t right.',
        emailValue: emailInput,
        next: nextUrl,
      });
    }

    await auth.issueSession(res, tenant);

    // Redirect to ?next if it's a safe same-origin path for this tenant,
    // otherwise to the tenant's own admin.
    const safeNext = nextUrl && nextUrl.startsWith(`/t/${tenant.slug}/`)
      ? nextUrl
      : `/t/${tenant.slug}/admin`;
    res.redirect(safeNext);
  } catch (err) { next(err); }
});

// ---------- POST /logout ----------
router.post('/logout', async (req, res) => {
  auth.clearSession(res);
  res.redirect(`${req.tenantPrefix}/admin/login`);
});

// ---------- GET /forgot-password ----------
router.get('/forgot-password', (req, res) => {
  res.render('auth/forgot-password', { sent: false, emailValue: '' });
});

// ---------- POST /forgot-password ----------
router.post('/forgot-password', async (req, res, next) => {
  try {
    const emailInput = String(req.body.email || '').trim().toLowerCase();
    const tenant = await tenants.getTenantByEmail(emailInput);

    // Always render success to avoid leaking which emails are registered.
    if (tenant) {
      const resetToken = await tenants.issueResetToken(tenant.slug);
      const msg = email.resetEmail({
        to: tenant.email,
        displayName: tenant.display_name,
        resetToken,
        req,
      });
      await email.sendEmail(msg);
    }

    res.render('auth/forgot-password', { sent: true, emailValue: emailInput });
  } catch (err) { next(err); }
});

module.exports = router;
