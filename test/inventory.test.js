// Warehouse inventory: catalogue, stock in/out/transfer/count, never below zero, repeated requests done once, many people
// at the same time, permissions, the module switch, history, low stock, reports, and the isolation between companies.
// Runs on SQLite and on PostgreSQL (with row level security).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-inventory-'));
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

let wh1; let wh2; let main1; let bin1; let main2; let widget; let gadget;

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await signIn('admin@veyra.ai', 'admin123');
  for (const [name, email] of [['Stock A', 'anna@a.example'], ['Stock B', 'bob@b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: ADMIN_PASSWORD })).status, 201);
  }
  anna = await signIn('anna@a.example', ADMIN_PASSWORD);
  bob = await signIn('bob@b.example', ADMIN_PASSWORD);
  tenantA = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Stock A'"))).id;
  tenantB = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Stock B'"))).id;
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

test('the module is off for a new company until an administrator switches it on', async () => {
  const off = await call(anna, 'GET', '/api/inventory/warehouses');
  assert.equal(off.status, 403, off.raw);
  for (const cookie of [anna, bob]) assert.equal((await call(cookie, 'PUT', '/api/settings/modules', { modules: { inventory: true } })).status, 200);
  assert.equal((await call(anna, 'GET', '/api/inventory/warehouses')).status, 200);
});

test('warehouses, zones, bins and products: checked input, unique codes, one main area per warehouse', async () => {
  assert.equal((await call(anna, 'POST', '/api/inventory/warehouses', { code: 'bad code!', name: 'x' })).status, 400);
  assert.equal((await call(anna, 'POST', '/api/inventory/warehouses', { code: 'TAS1' })).status, 400, 'a name is required');
  const a = await call(anna, 'POST', '/api/inventory/warehouses', { code: 'tas1', name: 'Tashkent 1', address: 'Yunusabad' });
  assert.equal(a.status, 201, a.raw);
  assert.equal(a.body.warehouse.code, 'TAS1');
  assert.equal((await call(anna, 'POST', '/api/inventory/warehouses', { code: 'TAS1', name: 'Again' })).status, 409);
  wh1 = a.body.warehouse.id;
  wh2 = (await call(ops, 'POST', '/api/inventory/warehouses', { code: 'SAM1', name: 'Samarkand' })).body.warehouse.id;
  assert.equal((await call(operator, 'POST', '/api/inventory/warehouses', { code: 'X1', name: 'x' })).status, 403, 'an operator only looks');
  // Company B may use the same code: codes are per company.
  assert.equal((await call(bob, 'POST', '/api/inventory/warehouses', { code: 'TAS1', name: 'B Tashkent' })).status, 201);

  const locations = (await call(anna, 'GET', `/api/inventory/warehouses/${wh1}/locations`)).body.locations;
  assert.deepEqual(locations.map((l) => l.code), ['MAIN']);
  main1 = locations[0].id;
  main2 = (await call(anna, 'GET', `/api/inventory/warehouses/${wh2}/locations`)).body.locations[0].id;
  const zone = await call(anna, 'POST', `/api/inventory/warehouses/${wh1}/locations`, { kind: 'zone', code: 'Z-A', name: 'Zone A' });
  assert.equal(zone.status, 201);
  const bin = await call(anna, 'POST', `/api/inventory/warehouses/${wh1}/locations`, { code: 'A-01-01', parentId: zone.body.location.id });
  assert.equal(bin.status, 201, bin.raw);
  bin1 = bin.body.location.id;
  assert.equal((await call(anna, 'POST', `/api/inventory/warehouses/${wh2}/locations`, { code: 'X', parentId: zone.body.location.id })).status, 400, 'a zone of another warehouse');
  assert.equal((await call(anna, 'POST', `/api/inventory/warehouses/${wh1}/locations`, { code: 'A-01-01' })).status, 409);

  const p = await call(anna, 'POST', '/api/inventory/products', { sku: 'wid-1', name: 'Widget', barcode: '4006381333931', lowStockThreshold: 5 });
  assert.equal(p.status, 201, p.raw);
  widget = p.body.product.id;
  gadget = (await call(anna, 'POST', '/api/inventory/products', { sku: 'GAD-1', name: 'Gadget', unit: 'box' })).body.product.id;
  assert.equal((await call(anna, 'POST', '/api/inventory/products', { sku: 'WID-1', name: 'Dup' })).status, 409, 'SKU is unique');
  assert.equal((await call(anna, 'POST', '/api/inventory/products', { sku: 'OTHER', name: 'Dup', barcode: '4006381333931' })).status, 409, 'barcode is unique');
  assert.equal((await call(anna, 'POST', '/api/inventory/products', { sku: 'NEG', name: 'x', lowStockThreshold: -1 })).status, 400);
});

test('stock in and out are counted right; never below zero; bad numbers refused', async () => {
  const inn = await move(ops, { kind: 'in', productId: widget, toLocationId: main1, quantity: 20, reference: 'PO-1' });
  assert.equal(inn.status, 201, inn.raw);
  assert.deepEqual([inn.body.movement.kind, inn.body.movement.quantity, inn.body.movement.toWarehouse, inn.body.movement.toLocation], ['in', 20, 'TAS1', 'MAIN']);
  assert.equal(await onHand(ops, widget), 20);
  for (const bad of [0, -3, 1.5, '7', null, true, 2e9]) assert.equal((await move(ops, { kind: 'in', productId: widget, toLocationId: main1, quantity: bad })).status, 400, String(bad));
  assert.equal((await move(ops, { kind: 'sell', productId: widget, toLocationId: main1, quantity: 1 })).status, 400);
  assert.equal((await move(ops, { kind: 'out', productId: widget, fromLocationId: main1, quantity: 8 })).status, 201);
  assert.equal(await onHand(ops, widget), 12);
  const tooMuch = await move(ops, { kind: 'out', productId: widget, fromLocationId: main1, quantity: 13 });
  assert.deepEqual([tooMuch.status, tooMuch.body.code], [409, 'INSUFFICIENT_STOCK']);
  assert.match(tooMuch.body.message, /12 available/);
  assert.equal(await onHand(ops, widget), 12, 'nothing changed');
  assert.equal((await move(ops, { kind: 'out', productId: widget, fromLocationId: bin1, quantity: 1 })).status, 409, 'an empty bin');
  const negative = await move(ops, { kind: 'out', productId: widget, fromLocationId: main1, quantity: 13, allowNegative: true });
  assert.equal(negative.status, 403, 'below zero needs inventory:adjust');
  assert.equal((await move(operator, { kind: 'in', productId: widget, toLocationId: main1, quantity: 1 })).status, 403, 'an operator cannot change stock');
  assert.equal((await move(ops, { kind: 'in', productId: widget, toLocationId: main1, quantity: 1 }, 'short')).body.code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal((await call(ops, 'POST', '/api/inventory/movements', { kind: 'in', productId: widget, toLocationId: main1, quantity: 1 })).status, 400, 'no key at all');
});

test('transfer between warehouses moves both sides or nothing', async () => {
  const t = await move(ops, { kind: 'transfer', productId: widget, fromLocationId: main1, toLocationId: main2, quantity: 5 });
  assert.equal(t.status, 201, t.raw);
  assert.deepEqual([t.body.movement.fromWarehouse, t.body.movement.toWarehouse], ['TAS1', 'SAM1']);
  assert.equal(await levelAt(tenantA, widget, main1), 7);
  assert.equal(await levelAt(tenantA, widget, main2), 5);
  assert.equal(await onHand(ops, widget), 12, 'a transfer does not change the total');
  const fail = await move(ops, { kind: 'transfer', productId: widget, fromLocationId: main2, toLocationId: bin1, quantity: 6 });
  assert.equal(fail.status, 409);
  assert.equal(await levelAt(tenantA, widget, main2), 5);
  assert.equal(await levelAt(tenantA, widget, bin1), 0, 'the receiving side was not credited');
  assert.equal((await move(ops, { kind: 'transfer', productId: widget, fromLocationId: main1, toLocationId: main1, quantity: 1 })).status, 400);
});

test('the same request twice is done once; a reused key with other content is refused', async () => {
  const key = newKey();
  const body = { kind: 'in', productId: gadget, toLocationId: main1, quantity: 4 };
  const first = await move(ops, body, key);
  const second = await move(ops, body, key);
  assert.deepEqual([first.status, second.status, second.body.duplicate], [201, 200, true]);
  assert.equal(second.body.movement.id, first.body.movement.id);
  assert.equal(await onHand(ops, gadget), 4, 'counted once');
  const reused = await move(ops, { ...body, quantity: 40 }, key);
  assert.deepEqual([reused.status, reused.body.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
  // Ten copies of one request at the same moment (a double-tap on a slow phone): one movement.
  const burstKey = newKey();
  const burst = await Promise.all(Array.from({ length: 10 }, () => move(ops, { kind: 'in', productId: gadget, toLocationId: main1, quantity: 1 }, burstKey)));
  assert.equal(burst.filter((r) => r.status === 201).length, 1);
  assert.equal(burst.filter((r) => r.status === 200).length, 9);
  assert.equal(await onHand(ops, gadget), 5);
});

test('many people taking stock at the same time: exact result, never below zero', async () => {
  await move(ops, { kind: 'in', productId: gadget, toLocationId: bin1, quantity: 10 });
  const people = [ops, anna, ops, anna];
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => move(people[i % people.length], { kind: 'out', productId: gadget, fromLocationId: bin1, quantity: 1 })));
  assert.equal(results.filter((r) => r.status === 201).length, 10, 'exactly the ten that were there');
  assert.equal(results.filter((r) => r.status === 409).length, 15);
  assert.equal(await levelAt(tenantA, gadget, bin1), 0);
  // Ins and outs mixed at the same time add up.
  await move(ops, { kind: 'in', productId: gadget, toLocationId: bin1, quantity: 50 });
  const mixed = await Promise.all(Array.from({ length: 30 }, (_, i) => move(i % 2 ? anna : ops, { kind: i % 3 === 0 ? 'in' : 'out', productId: gadget, fromLocationId: bin1, toLocationId: bin1, quantity: 2 })));
  assert.ok(mixed.every((r) => r.status === 201), 'all fit');
  assert.equal(await levelAt(tenantA, gadget, bin1), 50 + 10 * 2 - 20 * 2);
  const history = await runAsSystem(() => sql.get('SELECT COALESCE(SUM(CASE WHEN kind = ? THEN -quantity WHEN kind = ? AND to_location_id = ? THEN quantity ELSE 0 END), 0) AS net FROM stock_movements WHERE tenant_id = ? AND product_id = ? AND (from_location_id = ? OR to_location_id = ?)', ['out', 'in', bin1, tenantA, gadget, bin1, bin1]));
  assert.equal(Number(history.net), await levelAt(tenantA, gadget, bin1), 'the history adds up to the stock');
});

test('stock count (adjust): only with inventory:adjust, needs a reason, records the difference; below zero only for them', async () => {
  assert.equal((await move(ops, { kind: 'adjust', productId: widget, locationId: main1, countedQuantity: 3, reason: 'count' })).status, 403);
  assert.equal((await move(anna, { kind: 'adjust', productId: widget, locationId: main1, countedQuantity: 3 })).status, 400, 'a reason is required');
  const count = await move(anna, { kind: 'adjust', productId: widget, locationId: main1, countedQuantity: 3, reason: 'Monthly count' });
  assert.equal(count.status, 201, count.raw);
  assert.equal(count.body.movement.quantity, -4, '7 in the system, 3 counted');
  assert.equal(await levelAt(tenantA, widget, main1), 3);
  assert.equal(count.body.product.low, false, '3 + 5 in Samarkand = 8, above the level of 5');
});

test('low stock: listed and written to the activity log when the total falls to the level', async () => {
  // Widget: 3 in TAS1 + 5 in SAM1 = 8, level 5.
  assert.ok(!(await call(ops, 'GET', '/api/inventory/low-stock')).body.products.some((p) => p.id === widget));
  assert.equal((await move(ops, { kind: 'out', productId: widget, fromLocationId: main2, quantity: 4 })).body.product.low, true);
  const low = (await call(operator, 'GET', '/api/inventory/low-stock')).body.products;
  assert.deepEqual(low.map((p) => [p.sku, p.onHand]), [['WID-1', 4]]);
  const log = await runAsTenant(tenantA, () => database.listAudit(tenantA, { limit: 500 }));
  assert.ok(log.some((row) => row.action === 'inventory.low_stock' && row.detail.startsWith('WID-1: 4 left')));
  const negative = await move(anna, { kind: 'out', productId: widget, fromLocationId: main2, quantity: 3, allowNegative: true, reason: 'shipped before receipt was booked' });
  assert.equal(negative.status, 201, negative.raw);
  assert.equal(await levelAt(tenantA, widget, main2), -2, 'an administrator may go below zero on purpose');
  assert.ok((await runAsTenant(tenantA, () => database.listAudit(tenantA, { limit: 500 }))).some((row) => row.action === 'inventory.out' && /below zero allowed/.test(row.detail)));
  await move(anna, { kind: 'adjust', productId: widget, locationId: main2, countedQuantity: 0, reason: 'fix' });
});

test('history, scanning, reports and the link to a shipment', async () => {
  const shipment = await call(anna, 'POST', '/api/shipments', { customer: 'Stock customer', origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-20', delivery: '2026-12-24', weight: 1000, equipment: 'Dry Van' });
  assert.equal(shipment.status, 201, shipment.raw);
  const shipmentId = shipment.body.shipment.id;
  assert.match(shipmentId, /^SHP-\d+$/);
  const linked = await move(ops, { kind: 'out', productId: gadget, fromLocationId: bin1, quantity: 2, shipmentId });
  assert.equal(linked.status, 201, linked.raw);
  assert.equal(linked.body.movement.shipment, shipmentId);
  assert.equal(linked.body.movement.shipmentId, Number(shipmentId.slice(4)));
  assert.equal((await move(ops, { kind: 'out', productId: gadget, fromLocationId: bin1, quantity: 1, shipmentId: 99999999 })).status, 404);
  const forShipment = (await call(operator, 'GET', `/api/inventory/movements?shipmentId=${shipmentId}`)).body.items;
  assert.deepEqual(forShipment.map((m) => [m.kind, m.quantity, m.sku]), [['out', 2, 'GAD-1']]);

  const page1 = await call(operator, 'GET', `/api/inventory/movements?productId=${gadget}&limit=5`);
  assert.equal(page1.body.items.length, 5);
  assert.ok(page1.body.items.every((m) => m.actorName && m.createdAt));
  const page2 = await call(operator, 'GET', `/api/inventory/movements?productId=${gadget}&limit=5&before=${page1.body.next}`);
  assert.ok(page2.body.items.every((m) => m.id < page1.body.next));
  assert.equal((await call(operator, 'GET', '/api/inventory/movements?kind=nope')).status, 400);

  const byBarcode = (await call(operator, 'GET', '/api/inventory/lookup?code=4006381333931')).body;
  assert.equal(byBarcode.product.sku, 'WID-1');
  assert.equal((await call(operator, 'GET', '/api/inventory/lookup?code=gad-1')).body.product.sku, 'GAD-1', 'SKU in any case');
  assert.deepEqual((await call(operator, 'GET', '/api/inventory/lookup?code=a-01-01')).body.locations.map((l) => [l.warehouseCode, l.code]), [['TAS1', 'A-01-01']]);
  assert.equal((await call(operator, 'GET', '/api/inventory/lookup?code=nothing')).body.product, null);

  const report = (await call(operator, 'GET', `/api/inventory/report?warehouseId=${wh1}`)).body.rows;
  assert.ok(report.length >= 2 && report.every((row) => row.warehouse === 'TAS1'));
  const csv = await call(operator, 'GET', '/api/inventory/report?format=csv');
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.ok(csv.raw.startsWith('warehouse,location,sku,name,unit,quantity'));
  await call(anna, 'POST', '/api/inventory/products', { sku: 'EVIL', name: '=HYPERLINK("http://x")' });
  await move(anna, { kind: 'in', productId: (await call(anna, 'GET', '/api/inventory/products?q=EVIL')).body.products[0].id, toLocationId: main1, quantity: 1 });
  const csv2 = (await call(operator, 'GET', '/api/inventory/report?format=csv')).raw;
  assert.ok(csv2.includes(`"'=HYPERLINK(""http://x"")"`), 'a formula is neutralised');
});

test('archived products and closed warehouses', async () => {
  assert.equal((await call(anna, 'PATCH', `/api/inventory/products/${gadget}`, { active: false })).status, 200);
  assert.equal((await move(ops, { kind: 'in', productId: gadget, toLocationId: main1, quantity: 1 })).status, 409, 'no new stock for an archived product');
  assert.equal((await call(anna, 'PATCH', `/api/inventory/products/${gadget}`, { active: true })).status, 200);
  assert.equal((await call(anna, 'PATCH', `/api/inventory/warehouses/${wh2}`, { active: false })).status, 200);
  assert.equal((await move(ops, { kind: 'in', productId: gadget, toLocationId: main2, quantity: 1 })).status, 409, 'a closed warehouse');
  assert.equal((await call(anna, 'PATCH', `/api/inventory/warehouses/${wh2}`, { active: true })).status, 200);
});

test('company isolation: nothing of A is visible or usable from B', async () => {
  assert.ok((await call(bob, 'GET', '/api/inventory/warehouses')).body.warehouses.every((w) => w.name.startsWith('B ')));
  assert.equal((await call(bob, 'GET', '/api/inventory/products')).body.products.length, 0);
  assert.equal((await call(bob, 'GET', `/api/inventory/warehouses/${wh1}/locations`)).status, 404);
  assert.equal((await call(bob, 'PATCH', `/api/inventory/products/${widget}`, { name: 'stolen' })).status, 404);
  assert.equal((await call(bob, 'PATCH', `/api/inventory/warehouses/${wh1}`, { name: 'stolen' })).status, 404);
  assert.equal((await call(bob, 'POST', `/api/inventory/warehouses/${wh1}/locations`, { code: 'X' })).status, 404);
  const bobProduct = (await call(bob, 'POST', '/api/inventory/products', { sku: 'B1', name: 'B thing' })).body.product.id;
  assert.equal((await move(bob, { kind: 'in', productId: widget, toLocationId: main1, quantity: 1 })).status, 404, "A's product");
  assert.equal((await move(bob, { kind: 'in', productId: bobProduct, toLocationId: main1, quantity: 1 })).status, 404, "A's location");
  assert.equal((await call(bob, 'GET', `/api/inventory/movements?productId=${widget}`)).body.items.length, 0);
  assert.equal((await call(bob, 'GET', '/api/inventory/lookup?code=4006381333931')).body.product, null);
  assert.equal((await call(bob, 'GET', '/api/inventory/report')).body.rows.length, 0);
  // The same key in two companies is two different requests.
  const key = newKey();
  const bobLocation = (await call(bob, 'GET', `/api/inventory/warehouses/${(await call(bob, 'GET', '/api/inventory/warehouses')).body.warehouses[0].id}/locations`)).body.locations[0].id;
  assert.equal((await move(bob, { kind: 'in', productId: bobProduct, toLocationId: bobLocation, quantity: 1 }, key)).status, 201);
  assert.equal((await move(ops, { kind: 'in', productId: widget, toLocationId: main1, quantity: 1 }, key)).status, 201);
  if (!database.isPostgres) return;
  for (const table of ['warehouses', 'warehouse_locations', 'products', 'stock_levels', 'stock_movements']) {
    const seen = await runAsTenant(tenantB, () => sql.get(`SELECT COUNT(*) AS total FROM ${table} WHERE tenant_id = ?`, [tenantA]));
    assert.equal(Number(seen.total), 0, `${table}: B's connection sees none of A's rows`);
  }
  await assert.rejects(runAsTenant(tenantB, () => sql.run('UPDATE stock_levels SET quantity = 999 WHERE tenant_id = ?', [tenantA])).then(async () => {
    if (await levelAt(tenantA, widget, main1) === 999) throw new Error('changed');
    throw new Error('row-level security: nothing visible to change');
  }), /row-level security/);
});
