// Session authentication: JWT cookie signed with a secret from AWS Secrets
// Manager (or process.env.JWT_SECRET for local dev). A session cookie carries
// { slug, email } and is valid for 30 days.

const jwt = require('jsonwebtoken');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

const COOKIE_NAME = 'taplist_session';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;    // 30 days

let cachedSecret = null;

async function getJwtSecret() {
  if (cachedSecret) return cachedSecret;
  if (process.env.JWT_SECRET) {
    cachedSecret = process.env.JWT_SECRET;
    return cachedSecret;
  }
  if (process.env.JWT_SECRET_ARN) {
    const sm = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
    const res = await sm.send(new GetSecretValueCommand({ SecretId: process.env.JWT_SECRET_ARN }));
    cachedSecret = res.SecretString;
    return cachedSecret;
  }
  throw new Error('JWT_SECRET or JWT_SECRET_ARN must be set');
}

async function issueSession(res, tenant) {
  const secret = await getJwtSecret();
  const token = jwt.sign(
    { slug: tenant.slug, email: tenant.email },
    secret,
    { expiresIn: SESSION_TTL_SEC, algorithm: 'HS256' }
  );
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: SESSION_TTL_SEC * 1000,
    path: '/',
  });
}

function clearSession(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

async function readSession(req) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return null;
  try {
    const secret = await getJwtSecret();
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    return { slug: payload.slug, email: payload.email };
  } catch {
    return null;
  }
}

// Middleware: gates a route to a logged-in session whose tenant slug matches
// the request's tenant. Redirects to the login page with ?next=<original url>
// otherwise.
function requireAuth(req, res, next) {
  readSession(req).then(session => {
    if (!session) {
      const next = encodeURIComponent(req.originalUrl);
      return res.redirect(`${req.tenantPrefix}/admin/login?next=${next}`);
    }
    if (session.slug !== req.tenantSlug) {
      // Session is for a different tenant than this URL — bounce to their own
      // tenant's admin. They would hit login again if the cookie is invalid.
      return res.redirect(`/t/${session.slug}/admin`);
    }
    req.session = session;
    res.locals.session = session;
    next();
  }).catch(next);
}

// Middleware: gates a route to any authenticated super admin, regardless of
// which tenant they sit under. Used for the cross-tenant /super-admin area.
function requireSuperAdmin(req, res, next) {
  readSession(req).then(async session => {
    if (!session) {
      const next = encodeURIComponent(req.originalUrl);
      return res.redirect(`/?next=${next}`);
    }
    const tenants = require('./tenants');
    const tenant = await tenants.getTenantBySlug(session.slug);
    if (!tenant || !tenant.is_super_admin) {
      return res.status(403).send('Not authorised.');
    }
    req.session = session;
    req.superAdminTenant = tenant;
    res.locals.session = session;
    res.locals.superAdminTenant = tenant;
    next();
  }).catch(next);
}

// Lightweight: loads session (if any) onto req/res.locals but never redirects.
// Lets templates vary rendering based on whether the viewer is logged in.
function attachSession(req, res, next) {
  readSession(req).then(session => {
    req.session = session;
    res.locals.session = session;
    next();
  }).catch(() => next());
}

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_SEC,
  issueSession,
  clearSession,
  readSession,
  requireAuth,
  requireSuperAdmin,
  attachSession,
};
