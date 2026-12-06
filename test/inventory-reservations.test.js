// Stock reservations: only free stock can be reserved, reserved stock cannot be shipped or moved by anyone else,
// release and ship (with an "out" movement) once, many people at the same time, repeated requests done once,
// permissions and isolation between companies. Runs on SQLite and on PostgreSQL (with row level security).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-reservations-'));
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

let shelf; let shelf2; let widget; let bShelf; let bWidget;
const reserve = (cookie, body, key = newKey()) => call(cookie, 'POST', '/api/inventory/reservations', body, { 'Idempotency-Key': key });
const product = async (cookie, productId) => (await call(cookie, 'GET', '/api/inventory/products')).body.products.find((p) => p.id === productId);

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await signIn('admin@veyra.ai', 'admin123');
  for (const [name, email] of [['Res A', 'anna@a.example'], ['Res B', 'bob@b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: ADMIN_PASSWORD })).status, 201);
  }
  anna = await signIn('anna@a.example', ADMIN_PASSWORD);
  bob = await signIn('bob@b.example', ADMIN_PASSWORD);
  tenantA = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Res A'"))).id;
  tenantB = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Res B'"))).id;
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
});

async function setUp(cookie, code) {
  assert.equal((await call(cookie, 'PUT', '/api/settings/modules', { modules: { inventory: true } })).status, 200);
  const wh = (await call(cookie, 'POST', '/api/inventory/warehouses', { code, name: code })).body.warehouse.id;
  const loc = async (c) => { const r = await call(cookie, 'POST', `/api/inventory/warehouses/${wh}/locations`, { code: c }); assert.equal(r.status, 201, r.raw); return r.body.location.id; };
  const s1 = await loc('R-01'); const s2 = await loc('R-02');
  const p = (await call(cookie, 'POST', '/api/inventory/products', { sku: `${code}-W`, name: 'Widget', lowStockThreshold: 2 })).body.product.id;
  const r = await move(cookie, { kind: 'in', productId: p, toLocationId: s1, quantity: 10 });
  assert.equal(r.status, 201, r.raw);
  return { s1, s2, p };
}

test('set-up: stock on a shelf in two companies', async () => {
  ({ s1: shelf, s2: shelf2, p: widget } = await setUp(anna, 'RA1'));
  ({ s1: bShelf, p: bWidget } = await setUp(bob, 'RB1'));
  const p = await product(anna, widget);
  assert.deepEqual([p.onHand, p.reserved, p.available], [10, 0, 10]);
});

test('reserving takes free stock only; reserved stock cannot be shipped or moved by anyone else', async () => {
  const r = await reserve(ops, { productId: widget, locationId: shelf, quantity: 7, reference: 'Order 15' });
  assert.equal(r.status, 201, r.raw);
  assert.equal(r.body.reservation.status, 'active');
  assert.deepEqual([r.body.product.onHand, r.body.product.reserved, r.body.product.available], [10, 7, 3]);
  const tooMuch = await reserve(ops, { productId: widget, locationId: shelf, quantity: 4 });
  assert.equal(tooMuch.status, 409, tooMuch.raw);
  assert.equal(tooMuch.body.code, 'INSUFFICIENT_STOCK');
  assert.match(tooMuch.body.message, /3 available \(7 more reserved\)/);
  const out = await move(ops, { kind: 'out', productId: widget, fromLocationId: shelf, quantity: 4 });
  assert.equal(out.status, 409, 'out cannot take reserved stock');
  const transfer = await move(ops, { kind: 'transfer', productId: widget, fromLocationId: shelf, toLocationId: shelf2, quantity: 4 });
  assert.equal(transfer.status, 409, 'transfer cannot move reserved stock');
  assert.equal((await move(ops, { kind: 'out', productId: widget, fromLocationId: shelf, quantity: 3 })).status, 201, 'free stock still ships');
  const p = await product(anna, widget);
  assert.deepEqual([p.onHand, p.reserved, p.available, p.low], [7, 7, 0, true]);
  const report = (await call(anna, 'GET', '/api/inventory/report')).body.rows.find((row) => row.productId === widget);
  assert.deepEqual([report.quantity, report.reserved, report.available], [7, 7, 0]);
  assert.equal((await reserve(ops, { productId: widget, locationId: shelf2, quantity: 1 })).status, 409, 'an empty shelf has nothing to reserve');
});

test('the same request twice reserves once; the same key with other data is refused', async () => {
  assert.equal((await move(anna, { kind: 'in', productId: widget, toLocationId: shelf, quantity: 5 })).status, 201);
  const key = newKey();
  const first = await reserve(ops, { productId: widget, locationId: shelf, quantity: 2 }, key);
  const second = await reserve(ops, { productId: widget, locationId: shelf, quantity: 2 }, key);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.reservation.id, first.body.reservation.id);
  const other = await reserve(ops, { productId: widget, locationId: shelf, quantity: 3 }, key);
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal((await product(anna, widget)).reserved, 9);
  assert.equal((await call(ops, 'POST', `/api/inventory/reservations/${first.body.reservation.id}/release`, { reason: 'Order cancelled' })).status, 200);
});

test('many people reserving the last boxes at the same time: never more than there is', async () => {
  // free now: 12 on hand, 7 reserved -> 5 free
  const results = await Promise.all(Array.from({ length: 8 }, () => reserve(ops, { productId: widget, locationId: shelf, quantity: 1 })));
  const ok = results.filter((r) => r.status === 201);
  assert.equal(ok.length, 5, results.map((r) => r.status).join(','));
  assert.ok(results.every((r) => r.status === 201 || r.status === 409));
  const p = await product(anna, widget);
  assert.deepEqual([p.onHand, p.reserved, p.available], [12, 12, 0]);
  for (const r of ok) assert.equal((await call(ops, 'POST', `/api/inventory/reservations/${r.body.reservation.id}/release`, {})).status, 200);
});

test('release frees the stock; ship takes it out with one movement; each only once', async () => {
  const list = await call(operator, 'GET', '/api/inventory/reservations');
  assert.equal(list.status, 200);
  assert.equal(list.body.reservations.length, 1);
  const res = list.body.reservations[0];
  assert.equal(res.quantity, 7);
  const ship = await call(ops, 'POST', `/api/inventory/reservations/${res.id}/fulfil`, {});
  assert.equal(ship.status, 200, ship.raw);
  assert.equal(ship.body.reservation.status, 'fulfilled');
  assert.equal(ship.body.movement.kind, 'out');
  assert.equal(ship.body.movement.quantity, 7);
  assert.equal(ship.body.reservation.movementId, ship.body.movement.id);
  assert.deepEqual([ship.body.product.onHand, ship.body.product.reserved], [5, 0]);
  assert.equal((await call(ops, 'POST', `/api/inventory/reservations/${res.id}/fulfil`, {})).status, 409, 'shipped once');
  assert.equal((await call(ops, 'POST', `/api/inventory/reservations/${res.id}/release`, {})).status, 409, 'a shipped reservation cannot be released');
  const history = (await call(anna, 'GET', `/api/inventory/movements?productId=${widget}`)).body.items;
  assert.equal(history.filter((m) => m.reference === 'Order 15').length, 1);
  // Two people closing the same reservation: one wins.
  const twin = (await reserve(ops, { productId: widget, locationId: shelf, quantity: 2 })).body.reservation.id;
  const both = await Promise.all([call(ops, 'POST', `/api/inventory/reservations/${twin}/fulfil`, {}), call(anna, 'POST', `/api/inventory/reservations/${twin}/release`, {})]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await product(anna, widget)).reserved, 0);
  const all = (await call(anna, 'GET', '/api/inventory/reservations?status=all')).body.reservations;
  assert.ok(all.every((r) => r.status !== 'active'));
  assert.equal((await call(anna, 'GET', '/api/inventory/reservations?status=lost')).status, 400);
});

test('a stock count below the reserved amount: shipping is refused until it is fixed', async () => {
  assert.equal((await move(anna, { kind: 'in', productId: widget, toLocationId: shelf, quantity: 10 })).status, 201);
  const r = (await reserve(ops, { productId: widget, locationId: shelf, quantity: 4 })).body.reservation.id;
  const count = await move(anna, { kind: 'adjust', productId: widget, locationId: shelf, countedQuantity: 2, reason: 'Broken boxes' });
  assert.equal(count.status, 201, count.raw);
  const p = await product(anna, widget);
  assert.deepEqual([p.onHand, p.reserved, p.available], [2, 4, -2], 'the count shows the shortage');
  const ship = await call(ops, 'POST', `/api/inventory/reservations/${r}/fulfil`, {});
  assert.equal(ship.status, 409);
  assert.match(ship.body.message, /release the reservation/);
  assert.equal((await call(ops, 'POST', `/api/inventory/reservations/${r}/release`, { reason: 'Recount' })).status, 200);
  assert.equal((await product(anna, widget)).reserved, 0);
});

test('permissions, checked input and isolation between companies', async () => {
  assert.equal((await reserve(operator, { productId: widget, locationId: shelf, quantity: 1 })).status, 403, 'an operator only looks');
  assert.equal((await reserve(ops, { productId: widget, locationId: shelf, quantity: 0 })).status, 400);
  assert.equal((await reserve(ops, { productId: widget, locationId: shelf, quantity: 1.5 })).status, 400);
  assert.equal((await call(ops, 'POST', '/api/inventory/reservations', { productId: widget, locationId: shelf, quantity: 1 })).status, 400, 'a key is required');
  assert.equal((await reserve(ops, { productId: widget, locationId: shelf, quantity: 1, shipmentId: 999999 })).status, 404);
  // Company B cannot reserve A's stock, see A's reservations or close them.
  assert.equal((await reserve(bob, { productId: widget, locationId: shelf, quantity: 1 })).status, 404);
  assert.equal((await reserve(bob, { productId: bWidget, locationId: shelf, quantity: 1 })).status, 404);
  const aRes = (await reserve(ops, { productId: widget, locationId: shelf, quantity: 1 })).body.reservation.id;
  assert.equal((await call(bob, 'GET', '/api/inventory/reservations?status=all')).body.reservations.length, 0);
  for (const action of ['release', 'fulfil']) assert.equal((await call(bob, 'POST', `/api/inventory/reservations/${aRes}/${action}`, {})).status, 404);
  assert.equal((await reserve(bob, { productId: bWidget, locationId: bShelf, quantity: 3 })).status, 201);
  assert.equal((await product(anna, widget)).reserved, 1);
  const audit = await runAsTenant(tenantA, () => sql.all("SELECT action FROM audit_log WHERE tenant_id = ? AND action LIKE 'inventory.reserv%'", [tenantA]));
  assert.ok(audit.some((row) => row.action === 'inventory.reserved') && audit.some((row) => row.action === 'inventory.reservation_shipped') && audit.some((row) => row.action === 'inventory.reservation_released'));
});
