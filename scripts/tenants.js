#!/usr/bin/env node
// Tenant management CLI.
//
//   npm run tenants -- add --email x@y.com --name "The Fox" --password hunter2
//   npm run tenants -- list
//   npm run tenants -- delete <slug>
//   npm run tenants -- set-password <slug> <new-password>
//   npm run tenants -- show <slug>
//   npm run tenants -- migrate --email x@y.com --name "The Drunken Oak" --password hunter2 \
//                              [--backup-dir ./backups]
//
// The `migrate` subcommand is for the ONE-SHOT move from the old single-tenant
// data layout to the new multi-tenant one. It:
//   1. Dumps the current beers/settings/logs tables to JSON files in --backup-dir
//      (defaults to ./backups/<timestamp>).
//   2. Creates a tenant row from the supplied email/name/password.
//   3. Rewrites every beer, setting and log row to prefix its key with
//      {slug}#. Already-prefixed rows are skipped so the script is idempotent.
//
// After running migrate, add DEFAULT_TENANT_SLUG=<printed slug> to the Lambda
// env (via CDK) so the existing / and /admin routes keep working.
//
// This script requires AWS credentials (environment vars, ~/.aws/credentials,
// or an attached role). All table names come from the same env vars the app
// uses (BEERS_TABLE, SETTINGS_TABLE, LOGS_TABLE, TENANTS_TABLE); unset => the
// defaults TaplistBeers / TaplistSettings / TaplistLogs / TaplistTenants.

'use strict';

const fs = require('fs');
const path = require('path');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  ScanCommand,
  PutCommand,
  DeleteCommand,
} = require('@aws-sdk/lib-dynamodb');
const tenants = require('../src/tenants');

const BEERS_TABLE = process.env.BEERS_TABLE || 'TaplistBeers';
const SETTINGS_TABLE = process.env.SETTINGS_TABLE || 'TaplistSettings';
const LOGS_TABLE = process.env.LOGS_TABLE || 'TaplistLogs';

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'us-east-1',
});
const doc = DynamoDBDocumentClient.from(client);

function parseFlags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

async function scanAll(table) {
  const items = [];
  let cursor;
  do {
    const res = await doc.send(new ScanCommand({
      TableName: table,
      ExclusiveStartKey: cursor,
    }));
    items.push(...(res.Items || []));
    cursor = res.LastEvaluatedKey;
  } while (cursor);
  return items;
}

function timestampFolder() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

// -------------------- Subcommands --------------------

async function cmdAdd(flags) {
  const { email, name, password } = flags;
  if (!email || !name) {
    console.error('Usage: tenants add --email <email> --name <name> [--password <pwd>]');
    console.error('  Omit --password to generate a signup token instead.');
    process.exit(1);
  }
  const { slug, signup_token } = await tenants.createTenant({
    email,
    display_name: name,
    password: password === true ? undefined : password,
  });
  console.log('');
  console.log('Tenant created');
  console.log('  slug:         ', slug);
  console.log('  email:        ', email);
  console.log('  display_name: ', name);
  if (signup_token) {
    console.log('  signup_token: ', signup_token);
    console.log('  (expires in 7 days — share the signup URL with them)');
  } else {
    console.log('  password set.');
  }
  console.log('');
}

async function cmdInvite(flags) {
  const { email, name } = flags;
  const baseUrl = flags['base-url'] || process.env.APP_BASE_URL;
  if (!email || !name) {
    console.error('Usage: tenants invite --email <email> --name <display name> [--base-url https://...]');
    console.error('  Creates a tenant and emails them a signup link (SES_FROM_ADDRESS must be set).');
    console.error('  Without --base-url the link uses APP_BASE_URL, falling back to a printed token.');
    process.exit(1);
  }

  const { slug, signup_token } = await tenants.createTenant({
    email,
    display_name: name,
  });
  console.log(`\nTenant created (slug: ${slug})`);

  // Load the email helper lazily so this CLI works even when @aws-sdk/sesv2
  // isn't installed in the local node_modules (production bundle only).
  let email_helper;
  try { email_helper = require('../src/email'); } catch (e) {
    console.error('Could not load src/email.js — install deps first (npm install).');
    process.exit(1);
  }

  // Build a fake req so inviteEmail uses the base URL we configured.
  const fakeReq = {
    get: (h) => h.toLowerCase() === 'host' && baseUrl ? baseUrl.replace(/^https?:\/\//, '') : '',
    protocol: baseUrl && baseUrl.startsWith('http://') ? 'http' : 'https',
  };
  const msg = email_helper.inviteEmail({
    to: email,
    displayName: name,
    signupToken: signup_token,
    req: fakeReq,
  });

  const result = await email_helper.sendEmail(msg);
  if (result.delivered) {
    console.log(`\nInvite email sent to ${email}`);
    console.log(`Signup link (valid 7 days):\n  ${msg.url}`);
  } else {
    console.log(`\nEmail NOT delivered (${result.reason}).`);
    console.log(`Share this signup link with them manually (valid 7 days):\n  ${msg.url}`);
  }
  console.log('');
}

async function cmdList() {
  const rows = await tenants.listTenants();
  if (rows.length === 0) {
    console.log('(no tenants)');
    return;
  }
  console.log('');
  console.log('slug        email                         display name              status      created');
  console.log('----------- ----------------------------- ------------------------- ----------- ------------------------');
  for (const t of rows) {
    const status = t.password_hash ? 'active     ' : (t.signup_token ? 'invited    ' : 'no-password');
    const pad = (s, n) => (String(s || '').padEnd(n)).slice(0, n);
    console.log(
      `${pad(t.slug, 11)} ${pad(t.email, 29)} ${pad(t.display_name, 25)} ${status} ${t.created_at || ''}`
    );
  }
  console.log('');
}

async function cmdShow(flags) {
  const slug = flags._[0];
  if (!slug) {
    console.error('Usage: tenants show <slug>');
    process.exit(1);
  }
  const t = await tenants.getTenantBySlug(slug);
  if (!t) {
    console.error(`No tenant with slug ${slug}`);
    process.exit(1);
  }
  const redacted = { ...t };
  if (redacted.password_hash) redacted.password_hash = '(set)';
  console.log(JSON.stringify(redacted, null, 2));
}

async function cmdDelete(flags) {
  const slug = flags._[0];
  if (!slug) {
    console.error('Usage: tenants delete <slug>');
    process.exit(1);
  }
  if (!flags.yes) {
    console.error(`This removes the tenant row for "${slug}". It does NOT delete their beers, settings, logs or uploads — those stay in DynamoDB/S3 under the ${slug}# key prefix. Re-run with --yes to confirm.`);
    process.exit(1);
  }
  await tenants.deleteTenant(slug);
  console.log(`Tenant ${slug} removed.`);
}

async function cmdPromote(flags) {
  const slug = flags._[0];
  if (!slug) {
    console.error('Usage: tenants promote <slug>');
    console.error('  Grants super-admin access — can see the /super-admin dashboard.');
    process.exit(1);
  }
  await tenants.setSuperAdmin(slug, true);
  console.log(`Tenant ${slug} is now a super admin.`);
}

async function cmdDemote(flags) {
  const slug = flags._[0];
  if (!slug) {
    console.error('Usage: tenants demote <slug>');
    process.exit(1);
  }
  await tenants.setSuperAdmin(slug, false);
  console.log(`Tenant ${slug} is no longer a super admin.`);
}

async function cmdSetPassword(flags) {
  const slug = flags._[0];
  const password = flags._[1];
  if (!slug || !password) {
    console.error('Usage: tenants set-password <slug> <new-password>');
    process.exit(1);
  }
  await tenants.setTenantPassword(slug, password);
  console.log(`Password updated for ${slug}.`);
}

async function cmdMigrate(flags) {
  const { email, name, password } = flags;
  if (!email || !name || !password || password === true) {
    console.error('Usage: tenants migrate --email <email> --name <display name> --password <pwd> [--backup-dir ./backups]');
    process.exit(1);
  }

  const baseDir = flags['backup-dir'] || './backups';
  const backupDir = path.join(baseDir, timestampFolder());
  fs.mkdirSync(backupDir, { recursive: true });

  console.log(`Backing up existing tables to ${backupDir} ...`);
  const [beers, settings, logs] = await Promise.all([
    scanAll(BEERS_TABLE).catch(() => []),
    scanAll(SETTINGS_TABLE).catch(() => []),
    scanAll(LOGS_TABLE).catch(() => []),
  ]);
  fs.writeFileSync(path.join(backupDir, 'beers.json'), JSON.stringify(beers, null, 2));
  fs.writeFileSync(path.join(backupDir, 'settings.json'), JSON.stringify(settings, null, 2));
  fs.writeFileSync(path.join(backupDir, 'logs.json'), JSON.stringify(logs, null, 2));
  console.log(`  beers:    ${beers.length}`);
  console.log(`  settings: ${settings.length}`);
  console.log(`  logs:     ${logs.length}`);

  console.log(`\nCreating tenant...`);
  const { slug } = await tenants.createTenant({
    email,
    display_name: name,
    password,
  });
  console.log(`  slug: ${slug}`);

  console.log(`\nRewriting beer keys (${beers.length} rows)...`);
  let beerRewrites = 0;
  for (const b of beers) {
    if (!b.id || b.id.includes('#')) continue; // already migrated
    const newItem = { ...b, id: `${slug}#${b.id}`, tenant_id: slug };
    await doc.send(new PutCommand({ TableName: BEERS_TABLE, Item: newItem }));
    await doc.send(new DeleteCommand({ TableName: BEERS_TABLE, Key: { id: b.id } }));
    beerRewrites++;
  }
  console.log(`  rewritten: ${beerRewrites}`);

  console.log(`\nRewriting settings keys (${settings.length} rows)...`);
  let settingRewrites = 0;
  for (const s of settings) {
    if (!s.key || s.key.includes('#')) continue;
    const newItem = { ...s, key: `${slug}#${s.key}` };
    await doc.send(new PutCommand({ TableName: SETTINGS_TABLE, Item: newItem }));
    await doc.send(new DeleteCommand({ TableName: SETTINGS_TABLE, Key: { key: s.key } }));
    settingRewrites++;
  }
  console.log(`  rewritten: ${settingRewrites}`);

  console.log(`\nRewriting log keys (${logs.length} rows)...`);
  let logRewrites = 0;
  for (const l of logs) {
    if (!l.id || l.id.includes('#')) continue;
    const newItem = { ...l, id: `${slug}#${l.id}`, tenant_id: slug };
    await doc.send(new PutCommand({ TableName: LOGS_TABLE, Item: newItem }));
    await doc.send(new DeleteCommand({ TableName: LOGS_TABLE, Key: { id: l.id } }));
    logRewrites++;
  }
  console.log(`  rewritten: ${logRewrites}`);

  console.log('');
  console.log('Migration complete.');
  console.log('');
  console.log('NEXT STEPS:');
  console.log(`  1. Set DEFAULT_TENANT_SLUG=${slug} in the Lambda environment`);
  console.log(`     (infra/lib/taplist-stack.ts already reads this from process.env`);
  console.log(`      — add it to your deploy environment or hard-code it, then`);
  console.log(`      redeploy via the pipeline).`);
  console.log(`  2. Verify https://d1du9vme1u38sx.cloudfront.net/ still loads your tap list.`);
  console.log(`  3. Backups preserved at: ${backupDir}`);
  console.log('');
}

// -------------------- Entrypoint --------------------

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  switch (sub) {
    case 'add':          return cmdAdd(flags);
    case 'invite':       return cmdInvite(flags);
    case 'list':         return cmdList();
    case 'show':         return cmdShow(flags);
    case 'delete':       return cmdDelete(flags);
    case 'set-password': return cmdSetPassword(flags);
    case 'promote':      return cmdPromote(flags);
    case 'demote':       return cmdDemote(flags);
    case 'migrate':      return cmdMigrate(flags);
    default:
      console.error('Subcommands: add | invite | list | show | delete | set-password | promote | demote | migrate');
      process.exit(1);
  }
}

main().catch(e => {
  console.error('ERROR:', e.message || e);
  process.exit(1);
});
