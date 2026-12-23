// Token-redeeming routes for first-time signup and password reset. The URL
// contains the one-time token; we look up the tenant via that token and
// render a set-password form. On submit we hash the password, clear the
// token, log the user in, and send them to their tenant admin.

const express = require('express');
const tenants = require('../tenants');
const auth = require('../auth');

const router = express.Router();

// ---------- GET /signup/:token ----------
router.get('/signup/:token', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantBySignupToken(req.params.token);
    if (!tenant) {
      return res.status(404).render('auth/message', {
        title: 'Link expired',
        heading: 'Invite link no longer valid',
        body: 'This invite link has expired or has already been used. Ask whoever invited you to send a fresh one.',
      });
    }
    res.render('auth/signup', {
      tenant,
      token: req.params.token,
      error: null,
    });
  } catch (err) { next(err); }
});

// ---------- POST /signup/:token ----------
router.post('/signup/:token', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantBySignupToken(req.params.token);
    if (!tenant) {
      return res.status(404).render('auth/message', {
        title: 'Link expired',
        heading: 'Invite link no longer valid',
        body: 'This invite link has expired or has already been used. Ask whoever invited you to send a fresh one.',
      });
    }

    const password = String(req.body.password || '');
    const confirm = String(req.body.password_confirm || '');

    if (password.length < 8) {
      return res.status(400).render('auth/signup', {
        tenant,
        token: req.params.token,
        error: 'Password must be at least 8 characters.',
      });
    }
    if (password !== confirm) {
      return res.status(400).render('auth/signup', {
        tenant,
        token: req.params.token,
        error: 'Passwords don\'t match.',
      });
    }

    await tenants.setTenantPassword(tenant.slug, password);
    await auth.issueSession(res, tenant);
    res.redirect(`/t/${tenant.slug}/admin`);
  } catch (err) { next(err); }
});

// ---------- GET /reset/:token ----------
router.get('/reset/:token', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantByResetToken(req.params.token);
    if (!tenant) {
      return res.status(404).render('auth/message', {
        title: 'Link expired',
        heading: 'Reset link no longer valid',
        body: 'This password reset link has expired or has already been used. Request a new one from the login page.',
      });
    }
    res.render('auth/reset', {
      tenant,
      token: req.params.token,
      error: null,
    });
  } catch (err) { next(err); }
});

// ---------- POST /reset/:token ----------
router.post('/reset/:token', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantByResetToken(req.params.token);
    if (!tenant) {
      return res.status(404).render('auth/message', {
        title: 'Link expired',
        heading: 'Reset link no longer valid',
        body: 'This password reset link has expired or has already been used. Request a new one from the login page.',
      });
    }

    const password = String(req.body.password || '');
    const confirm = String(req.body.password_confirm || '');

    if (password.length < 8) {
      return res.status(400).render('auth/reset', {
        tenant,
        token: req.params.token,
        error: 'Password must be at least 8 characters.',
      });
    }
    if (password !== confirm) {
      return res.status(400).render('auth/reset', {
        tenant,
        token: req.params.token,
        error: 'Passwords don\'t match.',
      });
    }

    await tenants.setTenantPassword(tenant.slug, password);
    await auth.issueSession(res, tenant);
    res.redirect(`/t/${tenant.slug}/admin`);
  } catch (err) { next(err); }
});

module.exports = router;
