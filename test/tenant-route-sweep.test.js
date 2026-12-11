// P0-4: every API route that takes an id is tried by company B with company A's ids.
// 1. B must get 400/403/404 and never see A's data (a marker string).
// 2. A's rows in every company table are byte-for-byte the same after the sweep (nothing was changed or deleted).
// 3. A new route with an id fails this test until it is added to the sweep or to EXEMPT with a reason.
// Runs on SQLite and PostgreSQL (with row level security underneath).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-sweep-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 's.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '100000', LOGIN_RATE_LIMIT_MAX: '1000', NEXUS_ENABLED: 'false', DOCUMENT_STORAGE: 'database' });

const database = require('../database');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');
const { enableAllModules } = require('./helpers/modules');

const MARK = 'SWEEP-SECRET-OF-A';
let server; let base; let a; let b; let tenantA; let tenantB;
const ids = {};
const idsB = {};
const call = (cookie, method, url, body) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (...args) => { const res = await call(...args); const text = await res.text(); let parsed = null; try { parsed = JSON.parse(text); } catch (_) { /* not json */ } return { status: res.status, text, body: parsed }; };
const sys = (fn) => runAsSystem(fn);
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200, email);
  return res.headers.get('set-cookie').split(';')[0];
}
async function created(res, label) {
  assert.ok([200, 201].includes(res.status), `${label}: ${res.status} ${res.text.slice(0, 300)}`);
  return res.body;
}

// Routes with an id that are not "a company's record": each needs a reason.
const EXEMPT = {
  'GET /api/public/track/:token': 'public link by secret token; tested in tenant-isolation.test.js',
  'GET /track/:token': 'public page by secret token',
  'GET /api/public/driver/:token': 'driver link by secret token; tested in driver-links.test.js',
  'POST /api/public/driver/:token/report': 'driver link by secret token; tested in driver-links.test.js',
  'POST /api/public/driver/:token/pod': 'driver link by secret token; tested in driver-links.test.js',
  'GET /d/:token': 'driver page by secret token (static page, no data)',
  'GET /api/platform/backups/:name/file': 'platform owner only (platform-backup tests)',
  'PATCH /api/platform/tenants/:id/plan': 'platform owner only',
  'POST /api/integrations/inbox/:token': 'inbound email webhook, secret per company token',
  'POST /api/integrations/twilio/status/:token': 'Twilio callback, secret per message token',
  'POST /api/integrations/tracking/:provider/webhook': 'provider webhook, secret per company key',
  'GET /i/:token': 'customer invoice link by secret token (only its sha256 is stored); tested in invoices.test.js',
  'GET /api/reports/:name': 'report name, always the caller\'s own company (no company parameter); tested in reports.test.js',
  'GET /api/settings/mail-oauth/:provider/start': 'provider name, acts on the caller\'s own company only',
  'PUT /api/settings/tracking/:provider': 'provider name, acts on the caller\'s own company only',
  'POST /api/settings/tracking/:provider/rotate': 'provider name, acts on the caller\'s own company only',
  'DELETE /api/settings/tracking/:provider': 'provider name, acts on the caller\'s own company only'
};

function routes() {
  const out = [];
  const walk = (stack) => stack.forEach((layer) => {
    if (layer.route) for (const method of Object.keys(layer.route.methods)) out.push(`${method.toUpperCase()} ${layer.route.path}`);
    else if (layer.handle?.stack) walk(layer.handle.stack);
  });
  walk((app._router || app.router).stack);
  return [...new Set(out)].filter((route) => route.includes('/:'));
}

// Which of A's ids goes into each parameter, by the path segment before it.
function fill(route, source = ids) {
  const [method, pattern] = route.split(' ');
  const parts = pattern.split('/');
  const url = parts.map((part, index) => {
    if (!part.startsWith(':')) return part;
    const before = parts[index - 1];
    const rest = parts.slice(index + 1).join('/');
    // Routes that need their own record in a particular state (so one proof does not spoil the next).
    const perRoute = {
      'GET /api/shipments/:id/invoice': 'spareShipment', 'PATCH /api/admin/shipments/:id/status': 'spareShipment',
      'PATCH /api/shipments/:id/payment': 'dispatchedShipment', 'POST /api/shipments/:id/tracking': 'dispatchedShipment',
      'POST /api/shipments/:id/driver-link': 'dispatchedShipment',
      'POST /api/admin/shipments/:id/dispatch': 'freshShipment',
      'POST /api/v2/stops/:id/fail': 'stop2', 'POST /api/v2/stops/:id/retry': 'stop2', 'DELETE /api/v2/stops/:id': 'stop3',
      'POST /api/inbox/:id/dismiss': 'inbox2',
      'POST /api/invoices/:id/approve': 'invoiceToApprove', 'POST /api/invoices/:id/cancel': 'invoiceToCancel', 'POST /api/invoices/:id/send': 'invoiceToSend',
      'POST /api/inventory/reservations/:id/release': 'reservationToRelease', 'POST /api/inventory/reservations/:id/fulfil': 'reservationToFulfil'
    };
    const special = perRoute[route] && before !== 'attachments' ? perRoute[route] : before === 'legs' && rest.startsWith('stops') ? 'lastMileLeg' : before === 'legs' && rest.startsWith('warehouse') ? 'warehouseLeg' : null;
    const key = special || {
      shipments: 'shipment', scout: 'shipment', route: 'shipment', pulse: 'shipment', documents: 'document', legs: 'leg', trips: 'trip',
      stops: 'stop', quotes: 'quote', workflows: 'workflow', 'market-rates': 'marketRate', 'border-waits': 'borderWait', carriers: 'carrier',
      warehouses: 'warehouse', products: 'product', users: 'user', inbox: 'inbox', attachments: 'attachment', jobs: 'job', tasks: 'task',
      reviews: 'review', sessions: 'session', invoices: 'invoice'
    }[before];
    assert.ok(key && source[key] !== undefined, `${route}: no id of company A for "${part}" after "${before}" - add one to the sweep`);
    return encodeURIComponent(source[key]);
  }).join('/');
  return { method, url };
}

// A snapshot of every row company A owns, in every table that has tenant_id.
async function snapshotA() {
  return sys(async () => {
    const tables = database.isPostgres
      ? (await database.sql.all("SELECT table_name AS name FROM information_schema.columns WHERE column_name = 'tenant_id' AND table_schema = current_schema() ORDER BY table_name")).map((row) => row.name)
      : (await database.sql.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((row) => row.name);
    const hash = crypto.createHash('sha256');
    let rows = 0;
    for (const table of tables) {
      if (!database.isPostgres) {
        const columns = await database.sql.all(`PRAGMA table_info(${table})`);
        if (!columns.some((column) => column.name === 'tenant_id')) continue;
      }
      const data = await database.sql.all(`SELECT * FROM ${table} WHERE tenant_id = ? ORDER BY 1`, [tenantA]);
      rows += data.length;
      hash.update(table).update(JSON.stringify(data, (key, value) => (value && value.type === 'Buffer' ? Buffer.from(value.data).toString('base64') : value)));
    }
    return { digest: hash.digest('hex'), rows };
  });
}

const pdfOf = (tag) => Buffer.concat([Buffer.from(`%PDF-1.4\n% inbox ${tag}\n%%EOF`), Buffer.alloc(64, 3)]);

// Creates the same set of records for one company and returns their ids.
async function makeData(cookie, tenantId, tag) {
  const own = {};
  const load = await created(await json(cookie, 'POST', '/api/v2/shipments', {
    customer: tag, origin: 'Tashkent', destination: 'Hamburg', pickup: '2026-12-01', delivery: '2026-12-30', weight: 18000, equipment: 'Reefer',
    legs: [{ mode: 'ROAD', origin: 'Tashkent', destination: 'Poti', reference: tag }, { mode: 'OCEAN', origin: 'Poti', destination: 'Hamburg', reference: 'B-1', details: { containerNo: 'MSCU1234566' } }]
  }), 'shipment');
  own.shipment = load.shipment.id;
  own.leg = load.legs[0].id;
  const oneLeg = async (mode, label) => (await created(await json(cookie, 'POST', '/api/v2/shipments', {
    customer: tag, origin: 'Hamburg', destination: 'Hamburg', pickup: '2026-12-01', delivery: '2026-12-30', weight: 1000, equipment: 'Reefer',
    legs: [{ mode, origin: 'Hamburg hub', destination: 'Hamburg', reference: label }]
  }), label)).legs[0].id;
  own.lastMileLeg = await oneLeg('LAST_MILE', 'LM-1');
  own.warehouseLeg = await oneLeg('WAREHOUSE', 'WH-1');
  own.stop = (await created(await json(cookie, 'POST', `/api/v2/legs/${own.lastMileLeg}/stops`, { address: tag, contactName: 'Aziz', contactPhone: '+998 90 111 22 33', pieces: 4 }), 'stop')).stop.id;
  own.stop3 = (await created(await json(cookie, 'POST', `/api/v2/legs/${own.lastMileLeg}/stops`, { address: `${tag} 3`, contactName: 'Aziz', contactPhone: '+998 90 111 22 35', pieces: 1 }), 'stop 3')).stop.id;
  own.stop2 = (await created(await json(cookie, 'POST', `/api/v2/legs/${own.lastMileLeg}/stops`, { address: `${tag} 2`, contactName: 'Aziz', contactPhone: '+998 90 111 22 34', pieces: 2 }), 'stop 2')).stop.id;
  const upload = await fetch(`${base}/api/shipments/${own.shipment}/documents?type=cmr&filename=a.pdf`, { method: 'POST', headers: { 'content-type': 'application/pdf', cookie }, body: Buffer.concat([Buffer.from(`%PDF-1.4\n% ${tag}\n%%EOF`), Buffer.alloc(64, tag.length)]) });
  assert.equal(upload.status, 201);
  own.document = (await upload.json()).document.id;
  own.trip = (await created(await json(cookie, 'POST', '/api/v2/trips', { origin: 'Tashkent', destination: tag }), 'trip')).trip.id;
  own.spareShipment = (await created(await json(cookie, 'POST', '/api/shipments', { customer: tag, origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 1000, equipment: 'Reefer', customerRate: 2000 }), 'spare')).shipment.id;
  own.freshShipment = (await created(await json(cookie, 'POST', '/api/shipments', { customer: tag, origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 1000, equipment: 'Reefer' }), 'fresh')).shipment.id;
  own.dispatchedShipment = (await created(await json(cookie, 'POST', '/api/shipments', { customer: tag, origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 1000, equipment: 'Reefer' }), 'dispatched')).shipment.id;
  own.tripShipment = (await created(await json(cookie, 'POST', '/api/shipments', { customer: tag, origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 1000, equipment: 'Reefer' }), 'trip load')).shipment.id;
  // The last-mile leg is on the way, so its stops can be delivered or fail.
  for (const status of ['Booked', 'In Transit']) await created(await json(cookie, 'POST', `/api/v2/legs/${own.lastMileLeg}/status`, { status }), `last-mile ${status}`);
  await created(await json(cookie, 'POST', `/api/v2/legs/${own.warehouseLeg}/status`, { status: 'Booked' }), 'warehouse booked');
  own.quote = (await created(await json(cookie, 'POST', '/api/quotes', { customer: tag, origin: 'Tashkent, UZ', destination: 'Almaty, KZ', equipment: 'Reefer', price: 2500 }), 'quote')).quote.id;
  own.workflow = (await created(await json(cookie, 'POST', '/api/automation/workflows', { name: tag, trigger: 'shipment.created', actions: [{ type: 'create_task', title: tag }] }), 'workflow')).workflow.id;
  own.carrier = (await created(await json(cookie, 'POST', '/api/carriers', { name: tag, mode: 'Truckload', phone: '+998 71 200 00 11' }), 'carrier')).carrier.id;
  own.tripCarrier = (await created(await json(cookie, 'POST', '/api/carriers', { name: `${tag} trips`, mode: 'Truckload', phone: '+998 71 200 00 12' }), 'trip carrier')).carrier.id;
  own.freeCarrier = (await created(await json(cookie, 'POST', '/api/carriers', { name: `${tag} free`, mode: 'Truckload', phone: '+998 71 200 00 14' }), 'free carrier')).carrier.id;
  const dispatchCarrier = (await created(await json(cookie, 'POST', '/api/carriers', { name: `${tag} loads`, mode: 'Truckload', phone: '+998 71 200 00 13' }), 'load carrier')).carrier.id;
  for (const id of [own.freshShipment, own.dispatchedShipment]) await created(await json(cookie, 'PATCH', `/api/admin/shipments/${id}/status`, { status: 'Sourcing' }), 'sourcing');
  await created(await json(cookie, 'POST', `/api/admin/shipments/${own.dispatchedShipment}/dispatch`, { carrierId: Number(dispatchCarrier), rate: 900 }), 'dispatch');
  own.warehouse = (await created(await json(cookie, 'POST', '/api/inventory/warehouses', { code: 'WH-1', name: tag }), 'warehouse')).warehouse.id;
  own.product = (await created(await json(cookie, 'POST', '/api/inventory/products', { sku: 'sku-1', name: tag }), 'product')).product.id;
  // Stock on a shelf and two reservations of it: one to release, one to ship.
  const shelf = (await created(await json(cookie, 'POST', `/api/inventory/warehouses/${own.warehouse}/locations`, { code: 'R-01' }), 'shelf')).location.id;
  await created(await json(cookie, 'POST', '/api/inventory/movements', { kind: 'in', productId: own.product, toLocationId: shelf, quantity: 10, idempotencyKey: `sweep-in-${tenantId}` }), 'stock in');
  for (const name of ['reservationToRelease', 'reservationToFulfil']) {
    own[name] = (await created(await json(cookie, 'POST', '/api/inventory/reservations', { productId: own.product, locationId: shelf, quantity: 2, idempotencyKey: `sweep-${name}-${tenantId}` }), name)).reservation.id;
  }
  own.user = (await created(await json(cookie, 'POST', '/api/admin/users', { name: tag, email: `op-${tenantId}@sweep.example`, password: 'sweep-op-pass-12', role: 'operator' }), 'user')).user.id;
  await login(`op-${tenantId}@sweep.example`, 'sweep-op-pass-12'); // gives the operator a session to revoke
  own.adminEmail = tag === MARK ? 'anna@sweep-a.example' : 'bob@sweep-b.example';
  const sessionsOf = () => sys(async () => (await database.sql.all('SELECT s.public_id AS id FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE lower(u.email) = ? AND s.public_id IS NOT NULL', [own.adminEmail])).map((row) => row.id));
  const known = new Set(await sessionsOf());
  await login(own.adminEmail, 'CompanyPass2026'); // a second device of the admin, to remove from "my devices"
  // Exactly the session that login created (never the one the test is using).
  const fresh = (await sessionsOf()).filter((id) => !known.has(id));
  assert.equal(fresh.length, 1, 'one new session');
  own.session = fresh[0];
  await created(await json(cookie, 'POST', '/api/market-rates', { lines: `${tag}; Almaty; 1500` }), 'market rate');
  await created(await json(cookie, 'POST', '/api/border-waits', { lines: 'UZ; KZ; 6' }), 'border wait');
  await sys(async () => {
    own.marketRate = (await database.sql.get('SELECT id FROM market_rates WHERE tenant_id = ? ORDER BY id DESC', [tenantId])).id;
    own.borderWait = (await database.sql.get('SELECT id FROM border_waits WHERE tenant_id = ? ORDER BY id DESC', [tenantId])).id;
    const numeric = Number(String(own.shipment).replace(/\D/g, ''));
    // Rows that arrive from outside (email, background work, NEXUS) are planted as the server would.
    own.inbox = (await database.sql.run("INSERT INTO inbox_items (tenant_id, body, status, subject) VALUES (?, ?, 'new', ?)", [tenantId, tag, tag])).id;
    own.inbox2 = (await database.sql.run("INSERT INTO inbox_items (tenant_id, body, status, subject) VALUES (?, ?, 'new', ?)", [tenantId, tag, tag])).id;
    own.attachment = (await database.sql.run("INSERT INTO inbox_attachments (tenant_id, inbox_id, filename, mime, size, sha256, content) VALUES (?, ?, 'x.pdf', 'application/pdf', ?, ?, ?)", [tenantId, own.inbox, pdfOf(tag).length, crypto.createHash('sha256').update(pdfOf(tag)).digest('hex'), pdfOf(tag)])).id;
    own.job = (await database.sql.run("INSERT INTO jobs (tenant_id, kind, lane, payload, status, last_error) VALUES (?, 'test.sweep', 'sweep', '{}', 'dead', ?)", [tenantId, tag])).id;
    own.task = (await database.sql.run("INSERT INTO nexus_tasks (tenant_id, kind, title, dedupe_key, shipment_id) VALUES (?, 'check_document', ?, ?, ?)", [tenantId, tag, `sweep-${tag}`, numeric])).id;
  });
  own.review = await plantReview(tenantId, own.shipment, tag);
  const invoice = async () => (await created(await json(cookie, 'POST', '/api/invoices', { customer: { name: tag, phone: '+998 90 111 22 33' }, currency: 'USD', lines: [{ description: tag, quantity: '1', unitPrice: '100' }] }), 'invoice')).invoice.id;
  own.invoice = await invoice();
  own.invoiceToApprove = await invoice();
  own.invoiceToCancel = await invoice();
  own.invoiceToSend = await invoice();
  await created(await json(cookie, 'POST', `/api/invoices/${own.invoiceToSend}/approve`, {}), 'invoice approve');
  return own;
}

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const owner = await login('admin@veyra.ai', 'admin123');
  for (const [name, email] of [['Sweep A', 'anna@sweep-a.example'], ['Sweep B', 'bob@sweep-b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: 'CompanyPass2026' })).status, 201);
  }
  for (const name of ['Sweep A', 'Sweep B']) {
    const id = (await sys(() => database.sql.get('SELECT id FROM tenants WHERE name = ?', [name]))).id;
    assert.equal((await call(owner, 'PATCH', `/api/platform/tenants/${id}/plan`, { plan: 'enterprise', status: 'active' })).status, 200);
  }
  a = await login('anna@sweep-a.example', 'CompanyPass2026');
  b = await login('bob@sweep-b.example', 'CompanyPass2026');
  await enableAllModules(base, a);
  await enableAllModules(base, b);
  tenantA = (await sys(() => database.sql.get("SELECT id FROM tenants WHERE name = 'Sweep A'"))).id;
  tenantB = (await sys(() => database.sql.get("SELECT id FROM tenants WHERE name = 'Sweep B'"))).id;
  Object.assign(ids, await makeData(a, tenantA, MARK));
  Object.assign(idsB, await makeData(b, tenantB, 'company-b-own'));
});

// An AI review row for A, with whatever columns the table needs.
async function plantReview(tenantId, shipment, tag) {
  return sys(async () => {
    const columns = database.isPostgres
      ? await database.sql.all("SELECT column_name AS name, is_nullable = 'NO' AND column_default IS NULL AS required, data_type AS type FROM information_schema.columns WHERE table_name = 'ai_reviews' AND table_schema = current_schema()")
      : (await database.sql.all('PRAGMA table_info(ai_reviews)')).map((c) => ({ name: c.name, required: c.notnull && c.dflt_value === null && !c.pk, type: c.type }));
    const values = { tenant_id: tenantId, status: 'ready' };
    for (const column of columns) {
      if (!column.required || values[column.name] !== undefined || column.name === 'id') continue;
      const type = String(column.type).toLowerCase();
      values[column.name] = /int|numeric|real|double/.test(type) ? (column.name === 'shipment_id' ? Number(String(shipment).replace(/\D/g, '')) : 1) : column.name === 'status' ? 'ready' : `{"note":"${tag}"}`;
    }
    const names = Object.keys(values);
    return (await database.sql.run(`INSERT INTO ai_reviews (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map((n) => values[n]))).id;
  });
}

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('every route with an id is in the sweep or exempt with a reason', () => {
  const all = routes();
  assert.ok(all.length > 80, `found ${all.length} routes`);
  for (const route of all) if (!EXEMPT[route]) fill(route);
  for (const route of Object.keys(EXEMPT)) assert.ok(all.includes(route), `EXEMPT lists a route that no longer exists: ${route}`);
});

// A body that does the real thing on the caller's own records (own = that company's ids). Without one, a route could
// "pass" only because the body was invalid. Each body is first proven to work for B on B's own record (2xx);
// then the same request with A's id in the path must be refused.
const BODIES = {
  'POST /api/admin/users/:id/password': () => ({ newPassword: 'sweep-new-pass-73' }),
  'PATCH /api/shipments/:id': (own) => ({ customer: 'HACKED', weight: 1234 }),
  'PATCH /api/shipments/:id/payment': () => ({ carrierPaid: true }),
  'PUT /api/automation/workflows/:id': (own) => ({ name: 'HACKED', trigger: 'shipment.created', actions: [{ type: 'create_task', title: 'HACKED' }] }),
  'PATCH /api/automation/workflows/:id': () => ({ enabled: false }),
  'PATCH /api/quotes/:id': () => ({ price: 1 }),
  'POST /api/shipments/:id/tracking': () => ({ location: 'HACKED', eta: '2030-05-14T10:00' }),
  'POST /api/shipments/:id/messages/draft': () => ({ recipient: 'customer', purpose: 'eta' }),
  'POST /api/inbox/:id/attach': (own) => ({ shipmentId: own.shipment }),
  'PATCH /api/shipments/:id/documents/:docId': () => ({ type: 'pod' }),
  'PATCH /api/carriers/:id/status': () => ({ status: 'Inactive' }),
  'POST /api/admin/users/:id/mfa/reset': () => ({ currentPassword: 'CompanyPass2026' }),
  'PATCH /api/inventory/warehouses/:id': () => ({ name: 'HACKED' }),
  'POST /api/inventory/warehouses/:id/locations': () => ({ code: 'A-01-01' }),
  'PATCH /api/inventory/products/:id': () => ({ name: 'HACKED' }),
  'POST /api/inventory/reservations/:id/release': () => ({ reason: 'HACKED' }),
  'POST /api/inventory/reservations/:id/fulfil': () => ({ reason: 'HACKED' }),
  'PUT /api/invoices/:id': () => ({ customer: { name: 'HACKED' }, currency: 'USD', lines: [{ description: 'HACKED', quantity: '2', unitPrice: '1' }] }),
  'POST /api/invoices/:id/cancel': () => ({ reason: 'HACKED' }),
  'POST /api/invoices/:id/send': () => ({ channel: 'manual', note: 'HACKED' }),
  'PATCH /api/admin/users/:id': () => ({ role: 'operations' }),
  'PATCH /api/admin/shipments/:id/status': () => ({ status: 'Cancelled' }),
  'POST /api/admin/shipments/:id/dispatch': (own) => ({ carrierId: Number(own.freeCarrier), rate: 1000 }),
  'PUT /api/v2/shipments/:id/temperature-range': () => ({ min: 0, max: 4 }),
  'POST /api/v2/shipments/:id/temperatures': () => ({ celsius: 1, recordedAt: '2026-11-20T13:00Z' }),
  'POST /api/v2/shipments/:id/legs': () => ({ mode: 'ROAD', origin: 'X', destination: 'Y' }),
  'PATCH /api/v2/legs/:id': () => ({ origin: 'HACKED' }),
  'POST /api/v2/legs/:id/status': () => ({ status: 'Booked' }),
  'PUT /api/v2/shipments/:id/compliance': () => ({ customsStatus: 'Cleared', declarationNo: 'GTD-77' }),
  'POST /api/v2/legs/:id/stops': () => ({ address: 'HACKED', contactName: 'X', contactPhone: '+998 90 000 00 00', pieces: 1 }),
  'POST /api/v2/stops/:id/deliver': () => ({ receivedBy: 'HACKED' }),
  'POST /api/v2/stops/:id/fail': () => ({ reason: 'Shop closed' }),
  'POST /api/v2/legs/:id/warehouse/receive': () => ({ piecesExpected: 20, piecesReceived: 18, damagedPieces: 0, freeDays: 3, dailyRate: 10 }),
  'POST /api/v2/legs/:id/warehouse/release': () => ({ note: 'HACKED' }),
  'POST /api/v2/legs/:id/tracking': () => ({ location: 'HACKED', eta: '2026-12-06T18:00Z' }),
  'PUT /api/v2/legs/:id/payment': () => ({ paid: true }),
  'PUT /api/v2/documents/:id/leg': (own) => ({ legId: Number(String(own.leg).replace(/\D/g, '')) || own.leg }),
  'PATCH /api/v2/trips/:id': (own) => ({ destination: 'HACKED', carrierId: own.tripCarrier }),
  'POST /api/v2/trips/:id/shipments': (own) => ({ shipmentId: own.tripShipment }),
  'POST /api/v2/trips/:id/status': () => ({ status: 'Booked' }),
  'POST /api/v2/trips/:id/tracking': () => ({ location: 'HACKED', eta: '2026-12-02' })
};
// Routes whose success on B's own data cannot be shown in a test (no outside service here). Each says why.
// They are still tried with A's ids and must be refused; only the "body works" proof is missing.
const UNPROVEN = {
  'POST /api/shipments/:id/messages': 'needs a messaging provider (Twilio/email) configured',
  'POST /api/inbox/:id/parse': 'needs the AI provider',
  'POST /api/shipments/:id/documents/:docId/extract': 'needs the AI/OCR provider',
  'POST /api/shipments/:id/risk/task': 'only when the risk score is high',
  'POST /api/tasks/:id/approve': 'needs a task kind with an action',
  'POST /api/v2/stops/:id/retry': 'only after a failed stop (order dependent)',
  'DELETE /api/v2/trips/:id/shipments/:shipmentId': 'needs a load on the trip (order dependent)',
  'POST /api/v2/trips/:id/shipments/:shipmentId/deliver': 'needs a load on the trip (order dependent)',
  'POST /api/quotes/:id/convert': 'order dependent with the quote update',
  'POST /api/ai/reviews/:id/confirm': 'needs a complete AI result',
  'POST /api/admin/users/:id/mfa/reset': 'needs 2FA set up for the person (tried with the right password, so only ownership can refuse it)',
  'PUT /api/v2/legs/:id/payment': 'only after the leg is delivered',
  'POST /api/shipments/:id/documents': 'tried with a real PDF separately below'
};

test('company B gets nothing from any of company A\'s ids, and A\'s data is unchanged', async () => {
  const beforeSweep = await snapshotA();
  assert.ok(beforeSweep.rows > 15, `A owns ${beforeSweep.rows} rows`);
  const problems = [];
  const proven = [];
  // Reads first, then changes, deletes last (so B's own records still exist for the proofs).
  const order = (route) => (route.startsWith('GET') ? 0 : route.startsWith('DELETE') ? 2 : 1);
  for (const route of routes().filter((r) => !EXEMPT[r]).sort((x, y) => order(x) - order(y))) {
    const [method] = route.split(' ');
    const makeBody = BODIES[route] || (() => (method === 'GET' ? undefined : {}));
    // 1. With A's id in the path (and B's own ids or A's ids in the body): refused, nothing leaked.
    for (const body of method === 'GET' ? [undefined] : [makeBody(idsB), makeBody(ids)]) {
      const res = await json(b, method, fill(route, ids).url, body);
      if (![400, 403, 404, 409, 415, 422].includes(res.status)) problems.push(`${route} ${JSON.stringify(body)} -> ${res.status}: ${res.text.slice(0, 160)}`);
      if (res.text.includes(MARK)) problems.push(`${route} LEAKED A's data`);
    }
    // 2. The same request on B's own record works, so step 1 was a real test.
    if (UNPROVEN[route]) continue;
    const own = await json(b, method, fill(route, idsB).url, makeBody(idsB));
    if (own.status >= 200 && own.status < 300) proven.push(route);
    else problems.push(`NOT PROVEN ${route}: on B's own record it answered ${own.status}: ${own.text.slice(0, 160)}`);
  }
  assert.deepEqual(problems, []);
  assert.ok(proven.length > 70, `proven ${proven.length}`);
  const afterSweep = await snapshotA();
  assert.equal(afterSweep.rows, beforeSweep.rows, 'A has the same number of rows');
  assert.equal(afterSweep.digest, beforeSweep.digest, 'A\'s rows are byte-for-byte unchanged');
  // The upload route refuses JSON before it looks at the load (415), so try it with a real PDF.
  const pdfUpload = await fetch(`${base}/api/shipments/${ids.shipment}/documents?type=cmr&filename=b.pdf`, { method: 'POST', headers: { 'content-type': 'application/pdf', cookie: b }, body: Buffer.concat([Buffer.from('%PDF-1.4\n% from B\n%%EOF'), Buffer.alloc(64, 2)]) });
  assert.equal(pdfUpload.status, 404, 'B cannot add a file to A\'s load');
  assert.equal((await snapshotA()).digest, beforeSweep.digest);
  // And A still sees its own load.
  assert.equal((await json(a, 'GET', `/api/shipments/${ids.shipment}`)).status, 200);
});
