// Security audit (O-1): checks that run over the whole API, so a route added later cannot slip past them.
// 1. Every /api route except the short public list below needs a session: without one it answers 401.
// 2. Every platform-owner route refuses a company administrator (403).
// 3. A company administrator in the platform owner's own company cannot reset the owner's password, demote the owner or
//    switch the owner's account off (found in the audit: these two routes missed the rule the two-factor routes had).
// Runs on SQLite and on PostgreSQL (with row level security).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-secaudit-'));
Object.assign(process.env, {
  NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'sec.db'), PORT: '0', BCRYPT_COST: '10',
  API_RATE_LIMIT_MAX: '100000', LOGIN_RATE_LIMIT_MAX: '1000', NEXUS_ENABLED: 'false', DOCUMENT_STORAGE: 'database'
});

const database = require('../database');
const { app, initialize } = require('../server');

const PASSWORD = 'Orange-field-58';
let server; let base; let owner; let ownerId; let colleague; let colleagueId; let outsider;

// Routes anyone may call without a session, each with the reason. A new public route must be added here on purpose.
const PUBLIC = {
  'GET /api/health': 'load balancer health check',
  'GET /api/plans': 'pricing page',
  'GET /api/config': 'units and limits the sign-in page needs',
  'POST /api/signup': 'company sign-up (own rate limit)',
  'POST /api/register': 'invited sign-up (own rate limit)',
  'POST /api/login': 'sign-in (own rate limits)',
  'POST /api/login/mfa': 'second sign-in step, needs the signed challenge',
  'POST /api/logout': 'clears the cookie; works without one',
  'GET /api/public/track/:token': 'customer tracking link, secret token',
  'GET /api/public/driver/:token': 'driver link, secret token (only its sha256 is stored); tested in driver-links.test.js',
  'POST /api/public/driver/:token/report': 'driver link taps, secret token, own rate limits',
  'POST /api/public/driver/:token/pod': 'driver link POD photo, secret token, own rate limits',
  'POST /api/integrations/inbox/:token': 'order inbox webhook, secret address',
  'POST /api/integrations/twilio/status/:token': 'Twilio delivery status, secret address',
  'POST /api/integrations/gps': 'GPS webhook, own token',
  'POST /api/integrations/tracking/:provider/webhook': 'tracking provider webhook, signed',
  'POST /api/integrations/paddle/webhook': 'Paddle webhook, signed'
};

async function call(cookie, method, url, body) {
  const res = await fetch(`${base}${url}`, {
    method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined || method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(body)
  });
  const raw = await res.text();
  let parsed = null; try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed, raw };
}
async function signIn(email, password) {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200, `${email}: ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}

// Every route registered on the app (also those that lib/*-routes.js add), with the names of its handlers.
function apiRoutes() {
  const routes = [];
  for (const layer of app._router.stack) {
    if (!layer.route || typeof layer.route.path !== 'string' || !layer.route.path.startsWith('/api')) continue;
    for (const method of Object.keys(layer.route.methods)) {
      if (method === '_all') continue;
      routes.push({ method: method.toUpperCase(), path: layer.route.path, handlers: layer.route.stack.map((entry) => entry.handle.name) });
    }
  }
  return routes;
}
const concrete = (routePath) => routePath.replace(/:([A-Za-z]+)/g, (_, name) => (name === 'id' || name === 'shipmentId' ? 'SHP-1' : '1'));

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await signIn('admin@veyra.ai', 'admin123');
  ownerId = (await call(owner, 'GET', '/api/me')).body.user.id;
  // A second administrator in the platform owner's own company.
  const added = await call(owner, 'POST', '/api/admin/users', { name: 'Second Admin', email: 'second-admin@veyra.ai', password: PASSWORD, role: 'admin' });
  assert.equal(added.status, 201, added.raw);
  colleagueId = added.body.user.id;
  colleague = await signIn('second-admin@veyra.ai', PASSWORD);
  // An administrator of another company.
  const company = await call(owner, 'POST', '/api/platform/tenants', { companyName: 'Audit Co', adminName: 'Audit Admin', adminEmail: 'audit-admin@audit.example', adminPassword: PASSWORD });
  assert.equal(company.status, 201, company.raw);
  outsider = await signIn('audit-admin@audit.example', PASSWORD);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the route list is read (the sweeps below are not empty)', () => {
  assert.ok(apiRoutes().length > 150, `only ${apiRoutes().length} routes found`);
});

test('every /api route outside the public list runs the session check', () => {
  const missing = apiRoutes()
    .filter((route) => !PUBLIC[`${route.method} ${route.path}`])
    .filter((route) => !route.handlers.includes('authMiddleware'))
    .map((route) => `${route.method} ${route.path}`);
  assert.deepEqual(missing, [], 'routes without authMiddleware: add it, or add the route to PUBLIC with a reason');
});

test('every public route on the list still exists (the list does not hide a removed or renamed route)', () => {
  const existing = new Set(apiRoutes().map((route) => `${route.method} ${route.path}`));
  for (const key of Object.keys(PUBLIC)) assert.ok(existing.has(key), `${key} is on the public list but not registered`);
});

test('without a session every protected route answers 401 and shows no data', async () => {
  const wrong = [];
  for (const route of apiRoutes()) {
    if (PUBLIC[`${route.method} ${route.path}`]) continue;
    const res = await call(null, route.method, concrete(route.path), {});
    if (res.status !== 401) wrong.push(`${route.method} ${route.path} -> ${res.status} ${res.raw.slice(0, 80)}`);
  }
  assert.deepEqual(wrong, []);
});

test('a forged or foreign session cookie is refused everywhere it is tried', async () => {
  const forged = 'veyraSession=eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJpZCI6MSwianRpIjoieCIsImV4cCI6OTk5OTk5OTk5OX0.';
  for (const url of ['/api/me', '/api/shipments', '/api/admin/users', '/api/platform/tenants']) {
    assert.equal((await call(forged, 'GET', url)).status, 401, url);
  }
});

test('platform-owner routes refuse a company administrator, in another company and in the owner\'s own company', async () => {
  const platformRoutes = apiRoutes().filter((route) => route.handlers.includes('requirePlatformAdmin'));
  assert.ok(platformRoutes.length >= 5, `only ${platformRoutes.length} platform routes found`);
  for (const cookie of [outsider, colleague]) {
    for (const route of platformRoutes) {
      const res = await call(cookie, route.method, concrete(route.path), {});
      assert.equal(res.status, 403, `${route.method} ${route.path} -> ${res.status}`);
    }
  }
});

test('a company administrator cannot reset the platform owner\'s password', async () => {
  const res = await call(colleague, 'POST', `/api/admin/users/${ownerId}/password`, { newPassword: 'Taken-over-2026!' });
  assert.equal(res.status, 403, res.raw);
  // The owner's own password still works; the attacker's does not.
  await signIn('admin@veyra.ai', 'admin123');
  const attempt = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@veyra.ai', password: 'Taken-over-2026!' }) });
  assert.equal(attempt.status, 401);
});

test('a company administrator cannot demote or switch off the platform owner', async () => {
  assert.equal((await call(colleague, 'PATCH', `/api/admin/users/${ownerId}`, { role: 'operator' })).status, 403);
  assert.equal((await call(colleague, 'PATCH', `/api/admin/users/${ownerId}`, { active: false })).status, 403);
  const me = await call(owner, 'GET', '/api/me');
  assert.equal(me.status, 200, 'the owner is still signed in (no change revoked the session)');
  assert.equal(me.body.user.role, 'admin');
});

test('the same administrator can still manage ordinary colleagues, and the owner can still manage them', async () => {
  const added = await call(colleague, 'POST', '/api/admin/users', { name: 'Plain Member', email: 'plain@veyra.ai', password: PASSWORD, role: 'operator' });
  assert.equal(added.status, 201, added.raw);
  const memberId = added.body.user.id;
  assert.equal((await call(colleague, 'PATCH', `/api/admin/users/${memberId}`, { role: 'operations' })).status, 200);
  assert.equal((await call(colleague, 'POST', `/api/admin/users/${memberId}/password`, { newPassword: 'Another-field-77' })).status, 200);
  // The platform owner may change the second administrator.
  assert.equal((await call(owner, 'PATCH', `/api/admin/users/${colleagueId}`, { role: 'operations' })).status, 200);
});

test('another company\'s administrator cannot even see that the platform owner exists', async () => {
  assert.equal((await call(outsider, 'POST', `/api/admin/users/${ownerId}/password`, { newPassword: 'Taken-over-2026!' })).status, 404);
  assert.equal((await call(outsider, 'PATCH', `/api/admin/users/${ownerId}`, { active: false })).status, 404);
});
