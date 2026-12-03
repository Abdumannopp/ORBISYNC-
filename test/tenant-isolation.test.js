// Stage 4: company B guesses company A's ids and URLs on every kind of data and gets nothing.
// Runs on SQLite (application checks) and on PostgreSQL (application checks + row level security underneath).
// The database-level guarantee for the same tables is in rls.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-iso-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'i.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false', DOCUMENT_STORAGE: 'database' });

const database = require('../database');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');
const { enableAllModules } = require('./helpers/modules');
const { db } = database;

const MARK = 'SECRET-OF-COMPANY-A';
let server; let base; let a; let b; let tenantA; let ids = {};
const call = (cookie, method, url, body) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (...args) => { const res = await call(...args); const text = await res.text(); return { status: res.status, text, body: (() => { try { return JSON.parse(text); } catch (_) { return null; } })() }; };
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200, email);
  return res.headers.get('set-cookie').split(';')[0];
}
const sys = (text, params) => runAsSystem(() => database.sql.run(text, params));

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const owner = await login('admin@veyra.ai', 'admin123');
  for (const [name, email] of [['Company A', 'anna@a.example'], ['Company B', 'bob@b.example']]) {
    assert.equal((await call(owner, 'POST', '/api/platform/tenants', { companyName: name, adminName: name, adminEmail: email, adminPassword: 'CompanyPass2026' })).status, 201);
  }
  a = await login('anna@a.example', 'CompanyPass2026');
  b = await login('bob@b.example', 'CompanyPass2026');
  await enableAllModules(base, a);
  await enableAllModules(base, b);
  tenantA = (await runAsSystem(() => database.sql.get("SELECT id FROM tenants WHERE name = 'Company A'"))).id;

  // Company A's data, created through the API where one exists.
  const load = await json(a, 'POST', '/api/v2/shipments', {
    customer: MARK, origin: 'Tashkent', destination: 'Hamburg', pickup: '2026-12-01', delivery: '2026-12-30', weight: 18000, equipment: 'Reefer',
    legs: [{ mode: 'ROAD', origin: 'Tashkent', destination: 'Poti', reference: 'R-1' }, { mode: 'OCEAN', origin: 'Poti', destination: 'Hamburg', reference: 'B-1', details: { containerNo: 'MSCU1234566' } }]
  });
  assert.equal(load.status, 201, load.text);
  ids.shipment = load.body.shipment.id;
  ids.leg = load.body.legs[0].id;
  const upload = await fetch(`${base}/api/shipments/${ids.shipment}/documents?type=cmr&filename=a.pdf`, { method: 'POST', headers: { 'content-type': 'application/pdf', cookie: a }, body: Buffer.concat([Buffer.from(`%PDF-1.4\n% ${MARK}\n%%EOF`), Buffer.alloc(64, 1)]) });
  assert.equal(upload.status, 201);
  ids.document = (await upload.json()).document.id;
  const trip = await json(a, 'POST', '/api/v2/trips', { origin: 'Tashkent', destination: MARK });
  assert.equal(trip.status, 201, trip.text);
  ids.trip = trip.body.trip.id;
  const share = await json(a, 'POST', `/api/shipments/${ids.shipment}/share`);
  ids.token = share.body.path.split('/').pop();
  assert.equal((await json(a, 'PUT', '/api/settings/retention', { trackingDays: 91 })).status, 200);
  const numeric = Number(String(ids.shipment).replace(/\D/g, ''));
  // Rows that arrive from outside (email, background work, NEXUS) are planted as the server would.
  ids.inbox = (await sys("INSERT INTO inbox_items (tenant_id, body, status, subject) VALUES (?, ?, 'new', ?)", [tenantA, MARK, MARK])).id;
  ids.attachment = (await sys("INSERT INTO inbox_attachments (tenant_id, inbox_id, filename, mime, size, sha256, content) VALUES (?, ?, 'x.pdf', 'application/pdf', 3, ?, ?)", [tenantA, ids.inbox, 'b'.repeat(64), Buffer.from(MARK)])).id;
  ids.job = (await sys("INSERT INTO jobs (tenant_id, kind, lane, payload, status, last_error) VALUES (?, 'test.iso', 'iso', '{}', 'dead', ?)", [tenantA, MARK])).id;
  ids.task = (await sys("INSERT INTO nexus_tasks (tenant_id, kind, title, dedupe_key, shipment_id) VALUES (?, 'check_document', ?, 'iso-a', ?)", [tenantA, MARK, numeric])).id;
  await sys(`INSERT INTO tracking_events (tenant_id, provider, provider_event_id, event_type, event_classifier_code, event_time, received_at, status, shipment_id, location)
    VALUES (?, 'dcsa', 'iso-1', 'EQUIPMENT', 'ACT', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'recorded', ?, ?)`, [tenantA, numeric, MARK]);
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

// B asks; the answer must be "not found" / "forbidden" and must not carry any of A's data.
async function refused(method, url, body) {
  const res = await json(b, method, url, body);
  assert.ok([400, 403, 404].includes(res.status), `${method} ${url} answered ${res.status}: ${res.text.slice(0, 200)}`);
  assert.ok(!res.text.includes(MARK), `${method} ${url} leaked A's data`);
}

test('loads, documents (metadata and file bytes), presigned links and legs', async () => {
  const s = ids.shipment;
  await refused('GET', `/api/shipments/${s}`);
  await refused('GET', `/api/v2/shipments/${s}`);
  await refused('GET', `/api/shipments/${s}/documents`);
  await refused('GET', `/api/shipments/${s}/documents/${ids.document}/file`);
  await refused('GET', `/api/shipments/${s}/documents/${ids.document}/file?inline=1`);
  await refused('GET', `/api/shipments/${s}/documents/${ids.document}/download-url`);
  await refused('PATCH', `/api/shipments/${s}/documents/${ids.document}`, { type: 'pod' });
  await refused('DELETE', `/api/shipments/${s}/documents/${ids.document}`);
  // B's own load id with A's document id.
  const own = await json(b, 'POST', '/api/shipments', { customer: 'B co', origin: 'Tashkent', destination: 'Almaty', pickup: '2026-12-10', delivery: '2026-12-12', weight: 18000, equipment: 'Reefer' });
  await refused('GET', `/api/shipments/${own.body.shipment.id}/documents/${ids.document}/file`);
  await refused('GET', `/api/v2/legs/${ids.leg}`);
  await refused('PATCH', `/api/v2/legs/${ids.leg}`, { origin: 'Hacked' });
  await refused('POST', `/api/v2/legs/${ids.leg}/status`, { status: 'Cancelled' });
  await refused('POST', `/api/v2/legs/${ids.leg}/tracking`, { location: 'Hacked' });
  await refused('POST', `/api/v2/shipments/${s}/legs`, { mode: 'ROAD', origin: 'X', destination: 'Y' });
  await refused('GET', `/api/shipments/${s}/tracking-events`);
  // A's data is untouched and still A's.
  const mine = await json(a, 'GET', `/api/shipments/${s}/documents`);
  assert.equal(mine.body.documents.length, 1);
  assert.equal((await json(a, 'GET', `/api/v2/legs/${ids.leg}`)).body.leg.origin, 'Tashkent');
});

test('trips, inbox emails and their files, background jobs and NEXUS tasks', async () => {
  await refused('GET', `/api/v2/trips/${ids.trip}`);
  await refused('PATCH', `/api/v2/trips/${ids.trip}`, { destination: 'Hacked' });
  await refused('POST', `/api/v2/trips/${ids.trip}/status`, { status: 'Cancelled' });
  await refused('POST', `/api/v2/trips/${ids.trip}/shipments`, { shipmentId: ids.shipment });
  await refused('GET', `/api/inbox/${ids.inbox}/attachments/${ids.attachment}/file`);
  await refused('POST', `/api/inbox/${ids.inbox}/dismiss`);
  await refused('POST', `/api/inbox/${ids.inbox}/attach`, { shipmentId: ids.shipment });
  await refused('POST', `/api/jobs/${ids.job}/retry`);
  await refused('POST', `/api/tasks/${ids.task}/dismiss`);
  await refused('POST', `/api/tasks/${ids.task}/approve`);
  // B's own lists never show A's rows.
  for (const url of ['/api/v2/trips', '/api/inbox', '/api/jobs', '/api/jobs?status=dead', '/api/tasks', '/api/shipments', '/api/ai/reviews']) {
    const res = await json(b, 'GET', url);
    assert.equal(res.status, 200, url);
    assert.ok(!res.text.includes(MARK), `${url} lists A's data`);
  }
  // Still there for A.
  assert.equal((await runAsSystem(() => database.sql.get('SELECT status FROM nexus_tasks WHERE id = ?', [ids.task]))).status, 'open');
  assert.equal((await runAsSystem(() => database.sql.get('SELECT status FROM jobs WHERE id = ?', [ids.job]))).status, 'dead');
});

test('company settings and the public tracking link', async () => {
  const retention = await json(b, 'GET', '/api/settings/retention');
  assert.equal(retention.status, 200);
  assert.notEqual(retention.body.settings.trackingDays, 91, 'B sees its own settings, not A\'s');
  const tracking = await json(b, 'GET', '/api/settings/tracking');
  assert.ok(tracking.body.providers.every((provider) => !provider.connected));
  await refused('POST', `/api/shipments/${ids.shipment}/share`);
  await refused('DELETE', `/api/shipments/${ids.shipment}/share`);
  // The public link shows only what it was made for; a guessed token shows nothing.
  const pub = await json(null, 'GET', `/api/public/track/${ids.token}`);
  assert.equal(pub.status, 200);
  assert.ok(!pub.text.includes(MARK), 'the public page does not show the customer name');
  assert.equal((await json(null, 'GET', `/api/public/track/${'0'.repeat(48)}`)).status, 404);
  assert.equal((await json(null, 'GET', `/api/public/track/${ids.token.slice(0, -1)}x`)).status, 404);
});
