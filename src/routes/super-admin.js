// Cross-tenant super-admin dashboard. Only accessible to tenants whose row
// has is_super_admin = true. Lets the service operator invite new tenants,
// resend invites, trigger password resets and delete tenants.

const express = require('express');
const tenants = require('../tenants');
const email = require('../email');

const router = express.Router();

// ---------- Dashboard ----------
router.get('/', async (req, res, next) => {
  try {
    const rows = await tenants.listTenants();
    res.render('super-admin/index', {
      rows,
      flash: req.query.flash || null,
    });
  } catch (err) { next(err); }
});

// ---------- Invite a new tenant ----------
router.post('/invite', async (req, res, next) => {
  try {
    const emailInput = String(req.body.email || '').trim().toLowerCase();
    const name = String(req.body.name || '').trim();
    if (!emailInput || !name) {
      return res.redirect('/super-admin?flash=' + encodeURIComponent('Email and display name are required.'));
    }

    const existing = await tenants.getTenantByEmail(emailInput);
    if (existing) {
      return res.redirect('/super-admin?flash=' + encodeURIComponent(
        `${emailInput} already belongs to ${existing.slug}.`
      ));
    }

    const { slug, signup_token } = await tenants.createTenant({
      email: emailInput,
      display_name: name,
    });

    const msg = email.inviteEmail({
      to: emailInput,
      displayName: name,
      signupToken: signup_token,
      req,
    });
    const result = await email.sendEmail(msg);

    const flash = result.delivered
      ? `Invited ${emailInput} — email sent.`
      : `Created tenant ${slug}. Email NOT sent (${result.reason}). Share this link manually: ${msg.url}`;
    res.redirect('/super-admin?flash=' + encodeURIComponent(flash));
  } catch (err) { next(err); }
});

// ---------- Resend invite (new signup token + email) ----------
router.post('/tenants/:slug/resend-invite', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantBySlug(req.params.slug);
    if (!tenant) return res.redirect('/super-admin?flash=' + encodeURIComponent('Unknown tenant.'));
    if (tenant.password_hash) {
      return res.redirect('/super-admin?flash=' + encodeURIComponent(
        `${tenant.email} is already signed up — issue a password reset instead.`
      ));
    }

    const token = await tenants.reissueSignupToken(tenant.slug);
    const msg = email.inviteEmail({
      to: tenant.email,
      displayName: tenant.display_name,
      signupToken: token,
      req,
    });
    const result = await email.sendEmail(msg);

    const flash = result.delivered
      ? `Fresh invite sent to ${tenant.email}.`
      : `Email NOT sent (${result.reason}). Share this link manually: ${msg.url}`;
    res.redirect('/super-admin?flash=' + encodeURIComponent(flash));
  } catch (err) { next(err); }
});

// ---------- Trigger a password reset ----------
router.post('/tenants/:slug/reset-password', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantBySlug(req.params.slug);
    if (!tenant) return res.redirect('/super-admin?flash=' + encodeURIComponent('Unknown tenant.'));

    const token = await tenants.issueResetToken(tenant.slug);
    const msg = email.resetEmail({
      to: tenant.email,
      displayName: tenant.display_name,
      resetToken: token,
      req,
    });
    const result = await email.sendEmail(msg);

    const flash = result.delivered
      ? `Reset link sent to ${tenant.email}.`
      : `Email NOT sent (${result.reason}). Share this link manually: ${msg.url}`;
    res.redirect('/super-admin?flash=' + encodeURIComponent(flash));
  } catch (err) { next(err); }
});

// ---------- Delete a tenant ----------
router.post('/tenants/:slug/delete', async (req, res, next) => {
  try {
    // Don't let the super admin delete themselves.
    if (req.session && req.session.slug === req.params.slug) {
      return res.redirect('/super-admin?flash=' + encodeURIComponent(
        `Can't delete your own tenant from here — do it via the CLI.`
      ));
    }

    const tenant = await tenants.getTenantBySlug(req.params.slug);
    if (!tenant) return res.redirect('/super-admin?flash=' + encodeURIComponent('Unknown tenant.'));

    await tenants.deleteTenant(tenant.slug);
    res.redirect('/super-admin?flash=' + encodeURIComponent(
      `Deleted tenant ${tenant.slug} (${tenant.email}). Their beers, settings and uploads remain in DynamoDB/S3 under the ${tenant.slug}# prefix.`
    ));
  } catch (err) { next(err); }
});

module.exports = router;
