// Reports v2: money reports with stated formulas and coverage, other-currency loads kept apart, receivables by age,
// operations, warehouse, CSV (spreadsheet-safe), permissions and the wall between companies (platform owner included).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-reports-'));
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
  for (const [name, email] of [['Rep A', 'anna@a.example'], ['Rep B', 'bob@b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: ADMIN_PASSWORD })).status, 201);
  }
  anna = await signIn('anna@a.example', ADMIN_PASSWORD);
  bob = await signIn('bob@b.example', ADMIN_PASSWORD);
  tenantA = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Rep A'"))).id;
  tenantB = (await runAsSystem(() => sql.get("SELECT id FROM tenants WHERE name = 'Rep B'"))).id;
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

const report = async (cookie, name, query = '') => call(cookie, 'GET', `/api/reports/${name}${query}`);
const P = '?from=2026-12-01&to=2026-12-31';

async function plant(tenantId, { customer, rate = null, customerRate = null, currency = null, delivered, promised = null, paid = false, multi = false, carrier = null }) {
  return runAsSystem(async () => {
    const r = await sql.run(`INSERT INTO shipments (tenant_id, customer, origin, destination, status, rate, customer_rate, currency, delivery, customer_paid_at, leg_mode, carrier_id)
      VALUES (?, ?, 'Tashkent', 'Almaty', 'Delivered', ?, ?, ?, ?, ?, ?, ?)`, [tenantId, customer, rate, customerRate, currency, promised, paid ? `${delivered} 12:00:00` : null, multi ? 'multi' : 'single', carrier]);
    const id = r.id ?? r.lastID;
    await sql.run("INSERT INTO shipment_events (shipment_id, to_status, created_at) VALUES (?, 'Delivered', ?)", [id, `${delivered} 10:00:00`]);
    return id;
  });
}

test('set-up: loads with known answers in company A, and one load in company B', async () => {
  const carrierId = (await runAsSystem(() => sql.run("INSERT INTO carriers (tenant_id, name, mode, status) VALUES (?, 'Silk Road Trans', 'Truckload', 'Available')", [tenantA]))).id;
  await plant(tenantA, { customer: 'X Ltd', rate: 800, customerRate: 1000, delivered: '2026-12-02', promised: '2026-12-03', carrier: carrierId });
  await plant(tenantA, { customer: 'X Ltd', rate: 500, customerRate: 700, delivered: '2026-12-05', promised: '2026-12-04', carrier: carrierId });
  await plant(tenantA, { customer: '=HYPERLINK("http://evil")', rate: 300, delivered: '2026-12-06' });
  await plant(tenantA, { customer: 'Y Co', customerRate: 400, delivered: '2026-12-07' });
  await plant(tenantA, { customer: 'Y Co', rate: 100, customerRate: 250, delivered: '2026-11-01', paid: true });
  await plant(tenantA, { customer: 'Euro GmbH', rate: 100, customerRate: 150, currency: 'EUR', delivered: '2026-12-03' });
  const multi = await plant(tenantA, { customer: 'Y Co', customerRate: 500, delivered: '2026-12-08', multi: true });
  await runAsSystem(async () => {
    for (const [seq, price] of [[1, 200], [2, 150]]) await sql.run("INSERT INTO shipment_legs (tenant_id, shipment_id, sequence, mode, status, origin, destination, price) VALUES (?, ?, ?, 'ROAD', 'Delivered', 'A', 'B', ?)", [tenantA, multi, seq, price]);
  });
  await plant(tenantB, { customer: 'B Secret Customer', rate: 9000, customerRate: 99999, delivered: '2026-12-04' });
});

test('overview: every number matches the hand calculation, with coverage and what was left out', async () => {
  const res = await report(anna, 'overview', P);
  assert.equal(res.status, 200, res.raw);
  const { report: r } = res.body;
  assert.equal(r.currency, 'USD');
  assert.deepEqual(r.period, { from: '2026-12-01', to: '2026-12-31' });
  const t = r.totals;
  assert.equal(t.loadsDelivered, 5);
  assert.equal(t.revenue, 2600, '1000 + 700 + 400 + 500');
  assert.equal(t.cost, 1950, '800 + 500 + 300 + (200 + 150)');
  assert.equal(t.margin, 550, '200 + 200 + 150: only loads with both numbers');
  assert.equal(t.marginPct, 25, '550 / 2200');
  assert.equal(t.coverage, 60, '3 of 5 loads');
  assert.equal(t.loadsCounted, 3);
  assert.equal(t.loadsWithoutPrice, 1);
  assert.equal(t.loadsWithoutCost, 1);
  assert.equal(t.onTimeRate, 50, 'one on time, one late; the rest have no promised date');
  assert.deepEqual(r.foreignCurrencies, [{ currency: 'EUR', loads: 1 }], 'EUR load listed, never converted');
  assert.ok(r.notes.some((n) => /not yet confirmed by an accountant/.test(n)));
  assert.ok(r.notes.some((n) => /EUR: 1/.test(n)));
  assert.ok(r.formulas.length >= 5);
  assert.deepEqual(r.rows.map((row) => row.period), ['2026-12']);
  assert.equal(t.receivableOpen, 2600, 'all four priced December loads are unpaid');
  assert.equal(t.payableOpen, 1600, 'single-leg loads with a carrier price not marked paid: 800 + 500 + 300');
  // The period matters: a window with no deliveries is empty, not an error.
  const empty = (await report(anna, 'overview', '?from=2026-01-01&to=2026-01-31')).body.report;
  assert.equal(empty.totals.loadsDelivered, 0);
  assert.equal(empty.totals.coverage, null);
  // The November load shows when the period includes it.
  assert.equal((await report(anna, 'overview', '?from=2026-11-01&to=2026-12-31')).body.report.totals.loadsDelivered, 6);
});

test('customers, carriers, lanes, receivables and operations', async () => {
  const customers = (await report(anna, 'customers', P)).body.report;
  const x = customers.rows.find((r) => r.customer === 'X Ltd');
  assert.deepEqual([x.loads, x.revenue, x.cost, x.margin, x.marginPct, x.coverage], [2, 1700, 1300, 400, 23.5, 100]);
  assert.equal(customers.rows[0].customer, 'X Ltd', 'biggest revenue first');
  const carriers = (await report(anna, 'carriers', P)).body.report;
  const silk = carriers.rows.find((r) => r.carrier === 'Silk Road Trans');
  assert.deepEqual([silk.loads, silk.cost, silk.avgCost, silk.onTimeRate, silk.unpaid], [2, 1300, 650, 50, 1300]);
  const lanes = (await report(anna, 'lanes', P)).body.report;
  assert.equal(lanes.rows.length, 1);
  assert.equal(lanes.rows[0].lane, 'Tashkent → Almaty');
  assert.equal(lanes.rows[0].loads, 5);
  const rec = (await report(anna, 'receivables')).body.report;
  assert.equal(rec.totals.receivableOpen, 2600);
  assert.equal(rec.totals.loadsOpen, 4, 'the paid November load is not owed');
  assert.equal(rec.rows.reduce((s, r) => s + r.amount, 0), 2600, 'the age buckets add up to the total');
  assert.ok(rec.rows.every((r) => r.loads >= 0));
  assert.equal(rec.details.rows.find((r) => r.customer === 'X Ltd').amount, 1700);
  const ops = (await report(anna, 'operations', P)).body.report;
  assert.equal(ops.totals.loadsDelivered, 5);
  assert.equal(ops.totals.onTimeRate, 50);
  assert.ok(ops.rows.some((r) => r.status === 'Delivered' && r.loads >= 7));
});

test('CSV: spreadsheet-safe, with the formulas and the accountant note; the export is logged', async () => {
  const res = await fetch(`${base}/api/reports/customers${P}&format=csv`, { headers: { cookie: anna } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /report-customers\.csv/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'starts with a byte-order mark so Excel reads the letters right');
  const csv = bytes.toString('utf8');
  assert.ok(csv.startsWith('\uFEFFCustomer,Loads,Revenue,Carrier cost,Gross margin,Margin %,Coverage %'));
  assert.ok(csv.includes("\"'=HYPERLINK(\"\"http://evil\"\")\""), 'a customer name that looks like a formula is neutralised');
  assert.ok(!/^=HYPERLINK/m.test(csv));
  assert.ok(csv.includes('Revenue = sum of the customer price') && csv.includes('accountant'));
  const logged = await runAsTenant(tenantA, () => sql.all("SELECT detail FROM audit_log WHERE tenant_id = ? AND action = 'reports.exported'", [tenantA]));
  assert.equal(logged.length, 1);
});

test('warehouse report: stock, reserved and available, and movements in the period', async () => {
  assert.equal((await report(anna, 'warehouse')).status, 403, 'the inventory module is off until switched on');
  assert.equal((await call(anna, 'PUT', '/api/settings/modules', { modules: { inventory: true } })).status, 200);
  const wh = (await call(anna, 'POST', '/api/inventory/warehouses', { code: 'RW1', name: 'Main' })).body.warehouse.id;
  const loc = (await call(anna, 'POST', `/api/inventory/warehouses/${wh}/locations`, { code: 'R-01' })).body.location.id;
  const p = (await call(anna, 'POST', '/api/inventory/products', { sku: 'W-1', name: 'Widget', lowStockThreshold: 5 })).body.product.id;
  const key = () => `rep-${Math.random().toString(36).slice(2)}-key`;
  assert.equal((await call(anna, 'POST', '/api/inventory/movements', { kind: 'in', productId: p, toLocationId: loc, quantity: 10 }, { 'Idempotency-Key': key() })).status, 201);
  assert.equal((await call(anna, 'POST', '/api/inventory/reservations', { productId: p, locationId: loc, quantity: 4 }, { 'Idempotency-Key': key() })).status, 201);
  const w = (await report(anna, 'warehouse', '')).body.report;
  assert.deepEqual([w.totals.onHand, w.totals.reserved, w.totals.available], [10, 4, 6]);
  const row = w.rows.find((r) => r.sku === 'W-1');
  assert.deepEqual([row.onHand, row.reserved, row.available, row.low], [10, 4, 6, '']);
  assert.deepEqual(w.details.rows, [{ kind: 'Stock in', movements: 1, units: 10 }]);
});

test('permissions, input checks and the wall between companies (platform owner included)', async () => {
  assert.equal((await report(null, 'overview')).status, 401);
  assert.equal((await report(operator, 'overview', P)).status, 403, 'an operator has no analytics');
  assert.equal((await report(ops, 'overview', P)).status, 200, 'operations may');
  assert.equal((await report(anna, 'nope')).status, 404);
  for (const bad of ['?from=2026-13-01', '?from=2026-12-31&to=2026-12-01', '?from=2020-01-01&to=2026-12-31', '?from=abc']) assert.equal((await report(anna, 'overview', bad)).status, 400, bad);
  assert.equal((await call(anna, 'GET', '/api/reports')).body.reports.length, 7);
  // Company B sees only its own load; a company id in the request changes nothing.
  const b = (await report(bob, 'customers', `${P}&tenantId=${tenantA}&tenant_id=${tenantA}`)).body.report;
  assert.deepEqual(b.rows.map((r) => r.customer), ['B Secret Customer']);
  assert.equal(b.totals.revenue, 99999);
  const aText = (await report(anna, 'customers', P)).raw;
  assert.ok(!aText.includes('B Secret Customer') && !aText.includes('99999'));
  // The platform owner's own sign-in is a company of its own: A's and B's money is not there.
  const mine = await report(owner, 'customers', P);
  assert.ok(![403, 200].includes(mine.status) || !mine.raw.includes('B Secret Customer'), 'the owner does not see company B');
  assert.ok(!mine.raw.includes('X Ltd') && !mine.raw.includes('99999'), 'nor company A');
});
