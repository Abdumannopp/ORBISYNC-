// Printable labels (QR code + barcode): a PDF for products and locations, only the company's own records, limits.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-labels-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'i.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '100000', NEXUS_ENABLED: 'false', LOGIN_RATE_LIMIT_MAX: '1000', LOGIN_RATE_LIMIT_IP_MAX: '1000', LOGIN_RATE_LIMIT_ACCOUNT_MAX: '1000' });

const database = require('../database');
const { runAsSystem, runAsTenant } = require('../lib/tenant-context');
const { app, initialize } = require('../server');
const { sql } = database;

const PASSWORD = 'Orange-field-58';
const ADMIN_PASSWORD = 'CompanyPass2026';
let server; let base; let owner; let anna; let bob; let ops; let operator; let tenantA; let tenantB;
let keyNo = 0;
const newKey = () => `test-key-${Date.now()}-${keyNo += 1}`;

async function call(cookie, method, url, body, headers = {}) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  let parsed = null; try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed, raw, headers: res.headers, cookie: (res.headers.get('set-cookie') || '').split(';')[0] || null };
}
async function signIn(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200, `${email}: ${res.raw}`);
  return res.cookie;
}
const move = (cookie, body, key = newKey()) => call(cookie, 'POST', '/api/inventory/movements', body, { 'Idempotency-Key': key });
const onHand = async (cookie, productId) => (await call(cookie, 'GET', '/api/inventory/products')).body.products.find((p) => p.id === productId).onHand;
const levelAt = async (tenantId, productId, locationId) => Number((await runAsSystem(() => sql.get('SELECT quantity FROM stock_levels WHERE tenant_id = ? AND product_id = ? AND location_id = ?', [tenantId, productId, locationId])))?.quantity || 0);


before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await signIn('admin@veyra.ai', 'admin123');
  for (const [name, email] of [['Lab A', 'anna@a.example'], ['Lab B', 'bob@b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: ADMIN_PASSWORD })).status, 201);
  }
  anna = await signIn('anna@a.example', ADMIN_PASSWORD);
  bob = await signIn('bob@b.example', ADMIN_PASSWORD);
  tenantA = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Lab A'"))).id;
  tenantB = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Lab B'"))).id;
  for (const [email, role] of [['ops@a.example', 'operations'], ['op@a.example', 'operator']]) {
    assert.equal((await call(anna, 'POST', '/api/admin/users', { name: email, email, password: PASSWORD, role })).status, 201);
  }
  ops = await signIn('ops@a.example', PASSWORD);
  operator = await signIn('op@a.example', PASSWORD);
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

const labels = (cookie, query) => fetch(`${base}/api/inventory/labels?${query}`, { headers: { cookie } });
let productId; let otherProductId; let warehouseId; let locationId;

test('set-up: a product and a location in company A, a product in company B', async () => {
  for (const cookie of [anna, bob]) assert.equal((await call(cookie, 'PUT', '/api/settings/modules', { modules: { inventory: true } })).status, 200);
  productId = (await call(anna, 'POST', '/api/inventory/products', { sku: 'wid-1', name: 'Widget with a rather long name that must be cut short on the label', barcode: '4006381333931' })).body.product.id;
  warehouseId = (await call(anna, 'POST', '/api/inventory/warehouses', { code: 'LA1', name: 'Main' })).body.warehouse.id;
  locationId = (await call(anna, 'POST', `/api/inventory/warehouses/${warehouseId}/locations`, { code: 'A-01-02' })).body.location.id;
  otherProductId = (await call(bob, 'POST', '/api/inventory/products', { sku: 'b-1', name: 'B product' })).body.product.id;
});

test('product and location labels come as a PDF; anyone who can look at stock can print them', async () => {
  for (const query of [`type=product&ids=${productId}`, `type=location&warehouseId=${warehouseId}`, `type=location&ids=${locationId}&copies=3`]) {
    const res = await labels(operator, query);
    assert.equal(res.status, 200, query);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.ok(bytes.length > 1000);
  }
  assert.equal((await labels(null, `type=product&ids=${productId}`)).status, 401);
  const audit = await runAsTenant(tenantA, () => sql.all("SELECT detail FROM audit_log WHERE tenant_id = ? AND action = 'inventory.labels_printed' ORDER BY id", [tenantA]));
  assert.deepEqual(audit.map((r) => r.detail), ['product: 1 label', 'location: 2 labels', 'location: 3 labels']);
});

test('checked input, limits and isolation between companies', async () => {
  assert.equal((await labels(anna, 'type=other&ids=1')).status, 400);
  assert.equal((await labels(anna, 'type=product')).status, 400, 'choose a product');
  assert.equal((await labels(anna, 'type=location')).status, 400, 'choose a warehouse or locations');
  assert.equal((await labels(anna, 'type=product&ids=abc')).status, 400);
  assert.equal((await labels(anna, 'type=product&ids=999999')).status, 404);
  const many = await labels(anna, `type=product&ids=${productId}&copies=20`);
  assert.equal(many.status, 200, '20 copies of one label is fine');
  const tooMany = await labels(anna, `type=location&ids=${locationId}&copies=20`);
  assert.equal(tooMany.status, 200);
  // Company B cannot print A's labels, and A's names never reach B.
  assert.equal((await labels(bob, `type=product&ids=${productId}`)).status, 404);
  assert.equal((await labels(bob, `type=location&ids=${locationId}`)).status, 404);
  assert.equal((await labels(bob, `type=location&warehouseId=${warehouseId}`)).status, 404);
  assert.equal((await labels(anna, `type=product&ids=${otherProductId}`)).status, 404);
  // At most 105 labels (5 sheets) at a time.
  const { build, MAX_LABELS } = require('../lib/labels');
  await assert.rejects(build(Array.from({ length: MAX_LABELS + 1 }, () => ({ title: 'x', code: 'X' }))), /at most 105/);
  assert.ok((await build(Array.from({ length: MAX_LABELS }, () => ({ title: 'x', code: 'X' })))).length > 1000);
});
