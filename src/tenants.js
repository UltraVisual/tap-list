// Tenant management: slug generation, bcrypt password handling, CRUD.
// A tenant row looks like:
//   {
//     slug:                    "k3n2x9fa",       // partition key, 8 lowercase alphanum chars
//     email:                   "alice@example.com",
//     display_name:            "The Fox & Hound",
//     password_hash:           "$2a$10$...",     // bcrypt, empty until signup completed
//     signup_token:            "hex..."           // present until password set
//     signup_token_expires_at: 1733097600,        // epoch seconds
//     reset_token:             "hex..."           // present during password reset
//     reset_token_expires_at:  1733097600,
//     created_at:              "2026-09-27T12:00:00.000Z",
//   }

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  ScanCommand,
  DeleteCommand,
} = require('@aws-sdk/lib-dynamodb');

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'us-east-1',
});
const doc = DynamoDBDocumentClient.from(client);

const TENANTS_TABLE = process.env.TENANTS_TABLE || 'TaplistTenants';

const SLUG_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SLUG_LENGTH = 8;
const SIGNUP_TOKEN_TTL_SEC = 7 * 24 * 60 * 60;   // 7 days
const RESET_TOKEN_TTL_SEC = 24 * 60 * 60;        // 24 hours
const BCRYPT_ROUNDS = 10;

function generateSlug() {
  const bytes = crypto.randomBytes(SLUG_LENGTH);
  let out = '';
  for (let i = 0; i < SLUG_LENGTH; i++) {
    out += SLUG_ALPHABET[bytes[i] % SLUG_ALPHABET.length];
  }
  return out;
}

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

async function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

// Unique slug: generate until we hit one that isn't taken. Collision odds are
// negligible for 36^8 so this is effectively a single call.
async function generateUniqueSlug() {
  for (let i = 0; i < 10; i++) {
    const slug = generateSlug();
    const existing = await getTenantBySlug(slug);
    if (!existing) return slug;
  }
  throw new Error('Could not generate a unique slug after 10 attempts');
}

async function getTenantBySlug(slug) {
  if (!slug) return null;
  const result = await doc.send(new GetCommand({
    TableName: TENANTS_TABLE,
    Key: { slug },
  }));
  return result.Item || null;
}

async function getTenantByEmail(email) {
  if (!email) return null;
  const needle = String(email).toLowerCase();
  const result = await doc.send(new ScanCommand({
    TableName: TENANTS_TABLE,
    FilterExpression: 'email = :e',
    ExpressionAttributeValues: { ':e': needle },
  }));
  return (result.Items && result.Items[0]) || null;
}

async function getTenantBySignupToken(token) {
  if (!token) return null;
  const result = await doc.send(new ScanCommand({
    TableName: TENANTS_TABLE,
    FilterExpression: 'signup_token = :t',
    ExpressionAttributeValues: { ':t': token },
  }));
  const tenant = (result.Items && result.Items[0]) || null;
  if (!tenant) return null;
  if (tenant.signup_token_expires_at && tenant.signup_token_expires_at < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return tenant;
}

async function getTenantByResetToken(token) {
  if (!token) return null;
  const result = await doc.send(new ScanCommand({
    TableName: TENANTS_TABLE,
    FilterExpression: 'reset_token = :t',
    ExpressionAttributeValues: { ':t': token },
  }));
  const tenant = (result.Items && result.Items[0]) || null;
  if (!tenant) return null;
  if (tenant.reset_token_expires_at && tenant.reset_token_expires_at < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return tenant;
}

async function listTenants() {
  const result = await doc.send(new ScanCommand({ TableName: TENANTS_TABLE }));
  return (result.Items || []).sort(
    (a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))
  );
}

// Create a tenant. If `password` is supplied it's hashed and stored directly
// (super-admin creating own account). Otherwise a signup_token is generated
// and returned so the invite flow can email a signup link.
async function createTenant({ email, display_name, password, slug }) {
  if (!email || !display_name) {
    throw new Error('email and display_name are required');
  }
  const normalizedEmail = String(email).toLowerCase();
  const existingByEmail = await getTenantByEmail(normalizedEmail);
  if (existingByEmail) throw new Error(`Email ${normalizedEmail} already belongs to tenant ${existingByEmail.slug}`);

  const chosenSlug = slug || (await generateUniqueSlug());

  const now = new Date().toISOString();
  const item = {
    slug: chosenSlug,
    email: normalizedEmail,
    display_name,
    created_at: now,
  };

  let signupToken = null;
  if (password) {
    item.password_hash = await hashPassword(password);
  } else {
    signupToken = generateToken();
    item.signup_token = signupToken;
    item.signup_token_expires_at = Math.floor(Date.now() / 1000) + SIGNUP_TOKEN_TTL_SEC;
  }

  await doc.send(new PutCommand({
    TableName: TENANTS_TABLE,
    Item: item,
    ConditionExpression: 'attribute_not_exists(slug)',
  }));

  return { slug: chosenSlug, signup_token: signupToken };
}

// Set / change a tenant's password. Clears any pending signup/reset tokens.
async function setTenantPassword(slug, newPassword) {
  if (!newPassword || newPassword.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }
  const hash = await hashPassword(newPassword);
  await doc.send(new UpdateCommand({
    TableName: TENANTS_TABLE,
    Key: { slug },
    UpdateExpression: 'SET password_hash = :h REMOVE signup_token, signup_token_expires_at, reset_token, reset_token_expires_at',
    ExpressionAttributeValues: { ':h': hash },
    ConditionExpression: 'attribute_exists(slug)',
  }));
}

// Issue a password reset token for a tenant and return it.
async function issueResetToken(slug) {
  const token = generateToken();
  const expiresAt = Math.floor(Date.now() / 1000) + RESET_TOKEN_TTL_SEC;
  await doc.send(new UpdateCommand({
    TableName: TENANTS_TABLE,
    Key: { slug },
    UpdateExpression: 'SET reset_token = :t, reset_token_expires_at = :e',
    ExpressionAttributeValues: { ':t': token, ':e': expiresAt },
    ConditionExpression: 'attribute_exists(slug)',
  }));
  return token;
}

// Verify an email+password pair. Returns the tenant on success, null otherwise.
// Always runs a bcrypt compare to keep timing constant.
async function verifyCredentials(email, password) {
  const tenant = await getTenantByEmail(email);
  const hash = (tenant && tenant.password_hash) || '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidin';
  const ok = await bcrypt.compare(password || '', hash);
  if (!ok || !tenant || !tenant.password_hash) return null;
  return tenant;
}

async function deleteTenant(slug) {
  await doc.send(new DeleteCommand({
    TableName: TENANTS_TABLE,
    Key: { slug },
  }));
}

// Grant or revoke super-admin privilege. Super admins can see the
// cross-tenant /super-admin dashboard and manage other tenants.
async function setSuperAdmin(slug, isSuperAdmin) {
  await doc.send(new UpdateCommand({
    TableName: TENANTS_TABLE,
    Key: { slug },
    UpdateExpression: isSuperAdmin
      ? 'SET is_super_admin = :t'
      : 'REMOVE is_super_admin',
    ExpressionAttributeValues: isSuperAdmin ? { ':t': true } : undefined,
    ConditionExpression: 'attribute_exists(slug)',
  }));
}

// Re-issue a signup token (invite link) for a tenant that hasn't finished
// setup yet, or one whose original link expired.
async function reissueSignupToken(slug) {
  const token = generateToken();
  const expiresAt = Math.floor(Date.now() / 1000) + SIGNUP_TOKEN_TTL_SEC;
  await doc.send(new UpdateCommand({
    TableName: TENANTS_TABLE,
    Key: { slug },
    UpdateExpression: 'SET signup_token = :t, signup_token_expires_at = :e',
    ExpressionAttributeValues: { ':t': token, ':e': expiresAt },
    ConditionExpression: 'attribute_exists(slug)',
  }));
  return token;
}

module.exports = {
  generateSlug,
  generateToken,
  getTenantBySlug,
  getTenantByEmail,
  getTenantBySignupToken,
  getTenantByResetToken,
  listTenants,
  createTenant,
  setTenantPassword,
  issueResetToken,
  reissueSignupToken,
  verifyCredentials,
  deleteTenant,
  setSuperAdmin,
};
