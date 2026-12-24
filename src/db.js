// Multi-tenant DynamoDB access.
// Every function takes `tenantSlug` as its first argument. Item keys are
// composed as `{tenantSlug}#{localId}` so that scans can cheaply filter by
// tenant with begins_with() and so that no key collision is possible across
// tenants. Local IDs (e.g. `beer-1759…-xyz`) are the only part exposed in URLs.

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  ScanCommand,
  BatchWriteCommand,
  DeleteCommand,
} = require('@aws-sdk/lib-dynamodb');

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'us-east-1',
});
const docClient = DynamoDBDocumentClient.from(client);

const BEERS_TABLE = process.env.BEERS_TABLE || 'TaplistBeers';
const SETTINGS_TABLE = process.env.SETTINGS_TABLE || 'TaplistSettings';
const LOGS_TABLE = process.env.LOGS_TABLE || 'TaplistLogs';

function requireTenant(tenantSlug) {
  if (!tenantSlug) throw new Error('tenantSlug is required');
  return tenantSlug;
}

function composeId(tenantSlug, localId) {
  return `${requireTenant(tenantSlug)}#${localId}`;
}

function stripTenantPrefix(composed, tenantSlug) {
  const prefix = `${tenantSlug}#`;
  return composed && composed.startsWith(prefix) ? composed.slice(prefix.length) : composed;
}

// ---------- Settings ----------

async function getSettings(tenantSlug) {
  requireTenant(tenantSlug);
  const prefix = `${tenantSlug}#`;
  const result = await docClient.send(new ScanCommand({
    TableName: SETTINGS_TABLE,
    FilterExpression: 'begins_with(#k, :prefix)',
    ExpressionAttributeNames: { '#k': 'key' },
    ExpressionAttributeValues: { ':prefix': prefix },
  }));
  const settings = {};
  for (const item of result.Items || []) {
    const localKey = stripTenantPrefix(item.key, tenantSlug);
    settings[localKey] = item.value;
  }
  if (!settings.taproom_name) settings.taproom_name = 'My Tap Room';
  if (!settings.logo_path) settings.logo_path = '';
  if (!settings.theme) settings.theme = 'dark';
  return settings;
}

async function putSetting(tenantSlug, key, value) {
  await docClient.send(new PutCommand({
    TableName: SETTINGS_TABLE,
    Item: { key: composeId(tenantSlug, key), value },
  }));
}

// ---------- Beers ----------

// Project beers back to callers with local-only ids (without the tenant prefix).
function unwrapBeer(item, tenantSlug) {
  if (!item) return item;
  return { ...item, id: stripTenantPrefix(item.id, tenantSlug) };
}

async function scanBeers(tenantSlug, extraFilter, extraValues) {
  const prefix = `${tenantSlug}#`;
  const filter = `begins_with(id, :prefix)${extraFilter ? ' AND ' + extraFilter : ''}`;
  const values = { ':prefix': prefix, ...(extraValues || {}) };
  const result = await docClient.send(new ScanCommand({
    TableName: BEERS_TABLE,
    FilterExpression: filter,
    ExpressionAttributeValues: values,
  }));
  return (result.Items || []).map(i => unwrapBeer(i, tenantSlug));
}

async function getAllActiveBeers(tenantSlug) {
  const items = await scanBeers(tenantSlug, 'is_active = :active', { ':active': 1 });
  return items.sort((a, b) => a.tap_number - b.tap_number);
}

async function getOnTapBeers(tenantSlug) {
  const items = await scanBeers(
    tenantSlug,
    'is_active = :active AND is_draft = :draft',
    { ':active': 1, ':draft': 0 },
  );
  return items.sort((a, b) => a.tap_number - b.tap_number);
}

async function getDraftBeers(tenantSlug) {
  const items = await scanBeers(
    tenantSlug,
    'is_active = :active AND is_draft = :draft',
    { ':active': 1, ':draft': 1 },
  );
  return items.sort(
    (a, b) => new Date(b.updated_at) - new Date(a.updated_at)
  );
}

async function getBeerById(tenantSlug, id) {
  const result = await docClient.send(new GetCommand({
    TableName: BEERS_TABLE,
    Key: { id: composeId(tenantSlug, id) },
  }));
  return unwrapBeer(result.Item, tenantSlug);
}

async function createBeer(tenantSlug, beer) {
  requireTenant(tenantSlug);
  const localId = `beer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  const item = {
    id: composeId(tenantSlug, localId),
    tenant_id: tenantSlug,
    tap_number: beer.tap_number || 0,
    name: beer.name || 'Untitled',
    description: beer.description || '',
    abv: beer.abv || 0,
    style: beer.style || '',
    brewery: beer.brewery || '',
    image_path: beer.image_path || '',
    pints_remaining: beer.pints_remaining != null ? beer.pints_remaining : (beer.pints_total || 38),
    pints_total: beer.pints_total || 38,
    is_draft: beer.is_draft || 0,
    is_coming_soon: beer.is_coming_soon || 0,
    is_active: 1,
    created_at: now,
    updated_at: now,
  };
  await docClient.send(new PutCommand({ TableName: BEERS_TABLE, Item: item }));
  return unwrapBeer(item, tenantSlug);
}

async function updateBeer(tenantSlug, id, fields) {
  const expressions = [];
  const names = {};
  const values = {};

  for (const [key, val] of Object.entries(fields)) {
    const attrName = `#${key}`;
    const attrVal = `:${key}`;
    expressions.push(`${attrName} = ${attrVal}`);
    names[attrName] = key;
    values[attrVal] = val;
  }

  if (!fields.updated_at) {
    expressions.push('#updated_at = :updated_at');
    names['#updated_at'] = 'updated_at';
    values[':updated_at'] = new Date().toISOString();
  }

  await docClient.send(new UpdateCommand({
    TableName: BEERS_TABLE,
    Key: { id: composeId(tenantSlug, id) },
    UpdateExpression: 'SET ' + expressions.join(', '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
}

// ---------- Logs ----------

async function writeLogs(tenantSlug, entries) {
  requireTenant(tenantSlug);
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  const now = Date.now();
  const expiresAt = Math.floor(now / 1000) + 7 * 24 * 60 * 60; // 7 days
  const items = entries.slice(0, 100).map((e, i) => {
    const rand = Math.random().toString(36).slice(2, 8);
    const localId = `log-${now}-${i}-${rand}`;
    return {
      PutRequest: {
        Item: {
          id: composeId(tenantSlug, localId),
          tenant_id: tenantSlug,
          ts: Number(e.ts) || now,
          type: String(e.type || 'info').slice(0, 32),
          message: String(e.message || '').slice(0, 2000),
          stack: e.stack ? String(e.stack).slice(0, 4000) : undefined,
          url: e.url ? String(e.url).slice(0, 512) : undefined,
          client_id: e.client_id ? String(e.client_id).slice(0, 64) : undefined,
          user_agent: e.user_agent ? String(e.user_agent).slice(0, 512) : undefined,
          memory: e.memory || undefined,
          extra: e.extra || undefined,
          expires_at: expiresAt,
        },
      },
    };
  });

  for (let i = 0; i < items.length; i += 25) {
    const chunk = items.slice(i, i + 25);
    await docClient.send(new BatchWriteCommand({
      RequestItems: { [LOGS_TABLE]: chunk },
    }));
  }
  return items.length;
}

async function getRecentLogs(tenantSlug, limit = 200) {
  const prefix = `${tenantSlug}#`;
  const result = await docClient.send(new ScanCommand({
    TableName: LOGS_TABLE,
    Limit: 1000,
    FilterExpression: 'begins_with(id, :prefix)',
    ExpressionAttributeValues: { ':prefix': prefix },
  }));
  const items = (result.Items || [])
    .map(i => ({ ...i, id: stripTenantPrefix(i.id, tenantSlug) }))
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return items.slice(0, limit);
}

// ---------- Tenant usage stats (super-admin dashboard) ----------

async function getTenantStats(tenantSlug) {
  const prefix = `${tenantSlug}#`;
  const [beersRes, settingsRes] = await Promise.all([
    docClient.send(new ScanCommand({
      TableName: BEERS_TABLE,
      FilterExpression: 'begins_with(id, :p)',
      ExpressionAttributeValues: { ':p': prefix },
    })),
    docClient.send(new ScanCommand({
      TableName: SETTINGS_TABLE,
      FilterExpression: 'begins_with(#k, :p)',
      ExpressionAttributeNames: { '#k': 'key' },
      ExpressionAttributeValues: { ':p': prefix },
    })),
  ]);

  const beers = beersRes.Items || [];
  const active = beers.filter(b => b.is_active === 1);
  const onTap = active.filter(b => !b.is_draft);
  const drafts = active.filter(b => b.is_draft);
  const comingSoon = active.filter(b => b.is_coming_soon);
  const lastUpdated = beers.reduce((max, b) => {
    const t = b.updated_at || b.created_at;
    return t && (!max || t > max) ? t : max;
  }, null);

  const settingsMap = {};
  for (const s of settingsRes.Items || []) {
    settingsMap[stripTenantPrefix(s.key, tenantSlug)] = s.value;
  }

  return {
    beers_total: active.length,
    beers_on_tap: onTap.length,
    beers_draft: drafts.length,
    beers_coming_soon: comingSoon.length,
    last_beer_update: lastUpdated,
    has_logo: !!settingsMap.logo_path,
    theme: settingsMap.theme || 'dark',
    pour_pin_set: !!settingsMap.pour_pin_hash,
  };
}

// ---------- Tenant data purge (for delete-all flow) ----------

async function deleteByPrefix(table, keyAttr) {
  return async function (tenantSlug) {
    const prefix = `${tenantSlug}#`;
    let scanned = 0;
    let deleted = 0;
    let cursor;
    do {
      const res = await docClient.send(new ScanCommand({
        TableName: table,
        FilterExpression: `begins_with(#k, :p)`,
        ExpressionAttributeNames: { '#k': keyAttr },
        ExpressionAttributeValues: { ':p': prefix },
        ExclusiveStartKey: cursor,
      }));
      const items = res.Items || [];
      scanned += items.length;
      for (let i = 0; i < items.length; i += 25) {
        const chunk = items.slice(i, i + 25);
        await docClient.send(new BatchWriteCommand({
          RequestItems: {
            [table]: chunk.map(item => ({
              DeleteRequest: { Key: { [keyAttr]: item[keyAttr] } },
            })),
          },
        }));
        deleted += chunk.length;
      }
      cursor = res.LastEvaluatedKey;
    } while (cursor);
    return { scanned, deleted };
  };
}

const purgeTenantBeers    = deleteByPrefix(BEERS_TABLE, 'id');
const purgeTenantSettings = deleteByPrefix(SETTINGS_TABLE, 'key');
const purgeTenantLogs     = deleteByPrefix(LOGS_TABLE, 'id');

async function purgeTenantData(tenantSlug) {
  const [beers, settings, logs] = await Promise.all([
    purgeTenantBeers(tenantSlug),
    purgeTenantSettings(tenantSlug),
    purgeTenantLogs(tenantSlug),
  ]);
  return { beers, settings, logs };
}

module.exports = {
  getSettings,
  putSetting,
  getAllActiveBeers,
  getOnTapBeers,
  getDraftBeers,
  getBeerById,
  createBeer,
  updateBeer,
  writeLogs,
  getRecentLogs,
  getTenantStats,
  purgeTenantData,
  // helpers
  composeId,
  stripTenantPrefix,
};
