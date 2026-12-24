// Cross-tenant super-admin dashboard. Only accessible to tenants whose row
// has is_super_admin = true. Lets the service operator invite new tenants,
// resend invites, trigger password resets and delete tenants.

const express = require('express');
const tenants = require('../tenants');
const db = require('../db');
const s3 = require('../s3');
const email = require('../email');

const router = express.Router();

function flashRedirect(res, msg) {
  res.redirect('/super-admin?flash=' + encodeURIComponent(msg));
}

// ---------- Dashboard ----------
router.get('/', async (req, res, next) => {
  try {
    const rows = await tenants.listTenants();
    // Fetch per-tenant usage stats in parallel. Each stat call is 2 scans —
    // fine for a handful of tenants, we'd move to a DynamoDB GSI or
    // precomputed counter if this ever had to scale to hundreds.
    const stats = await Promise.all(
      rows.map(t => db.getTenantStats(t.slug).catch(() => null))
    );
    const rowsWithStats = rows.map((t, i) => ({ ...t, stats: stats[i] }));

    res.render('super-admin/index', {
      rows: rowsWithStats,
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
      return flashRedirect(res, 'Email and display name are required.');
    }

    const existing = await tenants.getTenantByEmail(emailInput);
    if (existing) {
      return flashRedirect(res, `${emailInput} already belongs to ${existing.slug}.`);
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

    flashRedirect(res, result.delivered
      ? `Invited ${emailInput} — email sent.`
      : `Created tenant ${slug}. Email NOT sent (${result.reason}). Share this link manually: ${msg.url}`
    );
  } catch (err) { next(err); }
});

// ---------- Resend invite (new signup token + email) ----------
router.post('/tenants/:slug/resend-invite', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantBySlug(req.params.slug);
    if (!tenant) return flashRedirect(res, 'Unknown tenant.');
    if (tenant.password_hash) {
      return flashRedirect(res, `${tenant.email} is already signed up — issue a password reset instead.`);
    }

    const token = await tenants.reissueSignupToken(tenant.slug);
    const msg = email.inviteEmail({
      to: tenant.email,
      displayName: tenant.display_name,
      signupToken: token,
      req,
    });
    const result = await email.sendEmail(msg);

    flashRedirect(res, result.delivered
      ? `Fresh invite sent to ${tenant.email}.`
      : `Email NOT sent (${result.reason}). Share this link manually: ${msg.url}`
    );
  } catch (err) { next(err); }
});

// ---------- Trigger a password reset ----------
router.post('/tenants/:slug/reset-password', async (req, res, next) => {
  try {
    const tenant = await tenants.getTenantBySlug(req.params.slug);
    if (!tenant) return flashRedirect(res, 'Unknown tenant.');

    const token = await tenants.issueResetToken(tenant.slug);
    const msg = email.resetEmail({
      to: tenant.email,
      displayName: tenant.display_name,
      resetToken: token,
      req,
    });
    const result = await email.sendEmail(msg);

    flashRedirect(res, result.delivered
      ? `Reset link sent to ${tenant.email}.`
      : `Email NOT sent (${result.reason}). Share this link manually: ${msg.url}`
    );
  } catch (err) { next(err); }
});

// ---------- Delete a tenant ----------
// `purge=1` ALSO deletes all beers, settings, logs and S3 uploads for the
// tenant. The UI requires typing the slug into a confirm field; the
// server double-checks it here so a crafted form can't delete the wrong row.
router.post('/tenants/:slug/delete', async (req, res, next) => {
  try {
    if (req.session && req.session.slug === req.params.slug) {
      return flashRedirect(res, `Can't delete your own tenant from here — do it via the CLI.`);
    }

    const tenant = await tenants.getTenantBySlug(req.params.slug);
    if (!tenant) return flashRedirect(res, 'Unknown tenant.');

    const purge = req.body.purge === '1' || req.body.purge === 'on';
    if (purge) {
      const confirmText = String(req.body.confirm_slug || '').trim();
      if (confirmText !== tenant.slug) {
        return flashRedirect(res, `Purge confirmation failed — typed slug didn't match "${tenant.slug}".`);
      }
    }

    let purgeSummary = '';
    if (purge) {
      const [dynamoCounts, s3Counts] = await Promise.all([
        db.purgeTenantData(tenant.slug),
        s3.purgeTenantUploads(tenant.slug),
      ]);
      purgeSummary = ` Purged ${dynamoCounts.beers.deleted} beers, ${dynamoCounts.settings.deleted} settings, ${dynamoCounts.logs.deleted} logs and ${s3Counts.deleted} uploaded files.`;
    }

    await tenants.deleteTenant(tenant.slug);

    flashRedirect(res, `Deleted tenant ${tenant.slug} (${tenant.email}).${purgeSummary}${purge ? '' : ' Their beers, settings and uploads remain under the ' + tenant.slug + '# prefix.'}`);
  } catch (err) { next(err); }
});

module.exports = router;
