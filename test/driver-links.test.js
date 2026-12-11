// Driver link: a private link per load that the driver opens on a phone (no app, no account).
// Checks: who may make one, what the driver sees (nothing about money or the customer), each tap moves the load along the
// normal path once (a tap sent twice after a dead zone is applied once), POD photos become the load's POD document,
// the link dies when it is replaced, removed, expired or the load is cancelled, another company cannot touch it,
// and only the driver page may ask for the phone's location.
// Runs on SQLite and on PostgreSQL (with row level security).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-driver-'));
Object.assign(process.env, {
  NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'd.db'), PORT: '0', BCRYPT_COST: '10',
  API_RATE_LIMIT_MAX: '100000', LOGIN_RATE_LIMIT_MAX: '1000', NEXUS_ENABLED: 'false', DOCUMENT_STORAGE: 'database'
});

const database = require('../database');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');

const PASSWORD = 'Orange-field-58';
let server; let base; let admin; let operator; let outsider;
const sys = (fn) => runAsSystem(fn);
const num = (id) => Number(String(id).replace(/\D/g, ''));

async function call(cookie, method, url, body, headers = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { ...(body !== undefined && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body))
  });
  const raw = await res.text();
  let parsed = null; try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed, raw, headers: res.headers };
}
async function signIn(email, password) {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200, `${email}: ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}

let carriers = 0;
// A load with a booked truck (Dispatched), each with its own carrier.
async function dispatchedLoad(extra = {}) {
  carriers += 1;
  const carrier = await call(admin, 'POST', '/api/carriers', { name: `Driver test carrier ${carriers}`, mode: 'Truckload', phone: '+998 90 123 45 67' });
  assert.equal(carrier.status, 201, carrier.raw);
  const created = await call(admin, 'POST', '/api/shipments', {
    customer: 'Secret Customer LLC', customerPhone: '+998 90 999 88 77', origin: 'Tashkent, UZ', destination: 'Almaty, KZ',
    pickup: '2026-12-10', delivery: '2026-12-12', weight: 18000, equipment: 'Reefer', customerRate: 2500, ...extra
  });
  assert.equal(created.status, 201, created.raw);
  const { id } = created.body.shipment;
  assert.equal((await call(admin, 'PATCH', `/api/admin/shipments/${id}/status`, { status: 'Sourcing' })).status, 200);
  const booked = await call(admin, 'POST', `/api/admin/shipments/${id}/dispatch`, { carrierId: Number(carrier.body.carrier.id), rate: 1800, driverName: 'Akmal', driverPhone: '+998 90 111 22 33', truckPlate: '01 A 123 BC' });
  assert.equal(booked.status, 200, booked.raw);
  return { id, carrierId: Number(carrier.body.carrier.id) };
}
async function newLink(id, hours) {
  const res = await call(admin, 'POST', `/api/shipments/${id}/driver-link`, hours === undefined ? {} : { hours });
  assert.equal(res.status, 201, res.raw);
  return res.body.path.split('/').pop();
}
const statusOf = async (id) => (await call(admin, 'GET', `/api/shipments/${id}`)).body.status;
const report = (token, body) => call(null, 'POST', `/api/public/driver/${token}/report`, body);
const clientId = () => crypto.randomUUID();
const jpeg = (tag) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`driver photo ${tag}`), Buffer.alloc(256, 7)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const pod = (token, body, type, id = clientId(), at = '') => call(null, 'POST', `/api/public/driver/${token}/pod?clientId=${id}${at ? `&at=${encodeURIComponent(at)}` : ''}`, body, { 'content-type': type });

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await signIn('admin@veyra.ai', 'admin123');
  operator = await signIn('demo@veyra.ai', 'demo123');
  const company = await call(admin, 'POST', '/api/platform/tenants', { companyName: 'Other Freight', adminName: 'Other Admin', adminEmail: 'other-admin@driver.example', adminPassword: PASSWORD });
  assert.equal(company.status, 201, company.raw);
  outsider = await signIn('other-admin@driver.example', PASSWORD);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => database.db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only someone who may change a load\'s status makes a driver link, and only for a booked single-truck load', async () => {
  const { id } = await dispatchedLoad();
  assert.equal((await call(operator, 'POST', `/api/shipments/${id}/driver-link`, {})).status, 403, 'a dispatcher without shipments:status cannot');
  for (const hours of [0, 337, 1.5, 'abc']) assert.equal((await call(admin, 'POST', `/api/shipments/${id}/driver-link`, { hours })).status, 400, `hours ${hours}`);
  const fresh = await call(admin, 'POST', '/api/shipments', { customer: 'X', origin: 'A', destination: 'B', pickup: '2026-12-10', delivery: '2026-12-12', weight: 100, equipment: 'Reefer' });
  const notBooked = await call(admin, 'POST', `/api/shipments/${fresh.body.shipment.id}/driver-link`, {});
  assert.equal(notBooked.status, 409);
  assert.match(notBooked.body.message, /Book a truck first/);
  const legs = await call(admin, 'POST', '/api/v2/shipments', {
    customer: 'Legs', origin: 'Tashkent', destination: 'Hamburg', pickup: '2026-12-01', delivery: '2026-12-30', weight: 1000, equipment: 'Reefer',
    legs: [{ mode: 'ROAD', origin: 'Tashkent', destination: 'Poti' }, { mode: 'OCEAN', origin: 'Poti', destination: 'Hamburg', details: { containerNo: 'MSCU1234566' } }]
  });
  assert.equal(legs.status, 201, legs.raw);
  assert.equal((await call(admin, 'POST', `/api/shipments/${legs.body.shipment.id}/driver-link`, {})).status, 409, 'a load with several legs');

  const made = await call(admin, 'POST', `/api/shipments/${id}/driver-link`, {});
  assert.equal(made.status, 201, made.raw);
  assert.match(made.body.path, /^\/d\/[a-f0-9]{48}$/);
  const hoursLeft = (Date.parse(made.body.expiresAt) - Date.now()) / 3600000;
  assert.ok(hoursLeft > 71.9 && hoursLeft <= 72, `default 72 hours, got ${hoursLeft}`);
  const token = made.body.path.split('/').pop();
  const stored = await sys(() => database.sql.all('SELECT token_hash AS h FROM driver_links WHERE shipment_id = ?', [num(id)]));
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0].h, token, 'only a hash of the secret is stored');
  assert.equal(stored[0].h, crypto.createHash('sha256').update(token).digest('hex'));
  const short = await call(admin, 'POST', `/api/shipments/${id}/driver-link`, { hours: 2 });
  assert.equal(short.status, 201);
  assert.ok(Date.parse(short.body.expiresAt) - Date.now() < 2 * 3600000 + 5000);
});

test('the driver sees the route of that one load and nothing about money, the customer or phones', async () => {
  const { id } = await dispatchedLoad();
  const token = await newLink(id);
  const page = await call(null, 'GET', `/d/${token}`);
  assert.equal(page.status, 200);
  assert.match(page.raw, /driver\.js/);
  assert.match(page.headers.get('permissions-policy'), /geolocation=\(self\)/);
  assert.match(page.headers.get('cache-control'), /no-store/);
  const home = await call(null, 'GET', '/');
  assert.match(home.headers.get('permissions-policy'), /geolocation=\(\)/, 'every other page still refuses location');

  const view = await call(null, 'GET', `/api/public/driver/${token}`);
  assert.equal(view.status, 200, view.raw);
  assert.equal(view.body.load, id);
  assert.equal(view.body.origin, 'Tashkent, UZ');
  assert.equal(view.body.status, 'Dispatched');
  assert.equal(view.body.truckPlate, '01 A 123 BC');
  assert.deepEqual(view.body.actions, ['loaded', 'on_the_way', 'delivered', 'pod']);
  for (const secret of ['Secret Customer', '2500', '1800', '999 88 77', '111 22 33', 'Driver test carrier', 'customer']) {
    assert.ok(!view.raw.includes(secret), `the driver view must not contain "${secret}"`);
  }
  assert.match(view.headers.get('cache-control'), /no-store/);
  for (const bad of ['abc', 'A'.repeat(48), crypto.randomBytes(24).toString('hex')]) {
    assert.equal((await call(null, 'GET', `/api/public/driver/${bad}`)).status, 404, bad);
    assert.equal((await report(bad, { clientId: clientId(), kind: 'loaded' })).status, 404, bad);
  }
});

test('each tap moves the load along the normal path once, also when the phone sends it twice', async () => {
  const { id, carrierId } = await dispatchedLoad();
  const token = await newLink(id);
  for (const body of [
    { clientId: 'short', kind: 'loaded' }, { clientId: clientId(), kind: 'cancel' }, { clientId: clientId(), kind: 'loaded', lat: 200, lng: 10 },
    { clientId: clientId(), kind: 'loaded', lat: 0, lng: 0 }, { clientId: clientId(), kind: 'loaded', at: 'yesterday' }
  ]) assert.equal((await report(token, body)).status, 400, JSON.stringify(body));
  assert.equal(await statusOf(id), 'Dispatched', 'bad taps changed nothing');

  const loaded = { clientId: clientId(), kind: 'loaded', lat: 41.311081, lng: 69.240562, accuracy: 12 };
  const first = await report(token, loaded);
  assert.equal(first.status, 200, first.raw);
  assert.equal(first.body.applied, true);
  assert.deepEqual(first.body.statuses, ['In Transit']);
  assert.equal(first.body.load.status, 'In Transit');
  const again = await report(token, loaded);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.applied, false);
  assert.equal(await statusOf(id), 'In Transit');
  const points = await sys(() => database.sql.all("SELECT location, note, lat, lng FROM tracking_updates WHERE shipment_id = ? AND source = 'driver'", [num(id)]));
  assert.equal(points.length, 1, 'the repeated tap added no second point');
  assert.equal(Number(points[0].lat), 41.311081);
  assert.match(points[0].note, /Driver link · loaded · ±12 m/);
  const events = await sys(() => database.sql.all('SELECT to_status AS status, note, actor_id AS actor FROM shipment_events WHERE shipment_id = ? ORDER BY id', [num(id)]));
  assert.deepEqual(events.filter((event) => /Driver link/.test(event.note || '')).map((event) => [event.status, event.actor]), [['In Transit', null]]);

  // A second "Loaded" (a new tap) changes nothing; "On the way" without a location still counts.
  const repeat = await report(token, { clientId: clientId(), kind: 'loaded' });
  assert.equal(repeat.body.result, 'already');
  const noFix = await report(token, { clientId: clientId(), kind: 'on_the_way' });
  assert.equal(noFix.body.result, 'on_the_way_no_position');

  // A tap that waited for signal says when it was made; one from the future is not believed.
  const late = await report(token, { clientId: clientId(), kind: 'on_the_way', lat: 42.1, lng: 69.5, at: new Date(Date.now() - 3 * 60000).toISOString() });
  assert.equal(late.body.result, 'on_the_way');
  const future = await report(token, { clientId: clientId(), kind: 'on_the_way', lat: 42.2, lng: 69.6, at: new Date(Date.now() + 3600000).toISOString() });
  assert.equal(future.body.result, 'on_the_way');
  const notes = (await sys(() => database.sql.all("SELECT note FROM tracking_updates WHERE shipment_id = ? AND source = 'driver' ORDER BY id", [num(id)]))).map((row) => row.note);
  assert.equal(notes.length, 3);
  assert.match(notes[1], /tapped .* UTC, sent .* UTC/);
  assert.doesNotMatch(notes[2], /tapped/);
  const latest = await call(admin, 'GET', `/api/shipments/${id}`);
  assert.equal(latest.body.lastLocation, '42.20000, 69.60000');

  const delivered = await report(token, { clientId: clientId(), kind: 'delivered', lat: 43.238949, lng: 76.889709 });
  assert.equal(delivered.status, 200, delivered.raw);
  assert.deepEqual(delivered.body.statuses, ['Delivered']);
  assert.deepEqual(delivered.body.load.actions, ['pod'], 'after delivery only photos');
  assert.equal(await statusOf(id), 'Delivered');
  const carrier = await sys(() => database.sql.get('SELECT status FROM carriers WHERE id = ?', [carrierId]));
  assert.equal(carrier.status, 'Available', 'the carrier is free again, as with a delivery the office records');
  const after = await report(token, { clientId: clientId(), kind: 'on_the_way', lat: 43.2, lng: 76.9 });
  assert.equal(after.status, 200);
  assert.equal(after.body.result, 'ignored');
  assert.equal(await statusOf(id), 'Delivered');

  const status = await call(admin, 'GET', `/api/shipments/${id}/driver-link`);
  assert.equal(status.status, 200);
  assert.equal(status.body.link.active, true);
  assert.ok(status.body.link.lastUsedAt);
  assert.deepEqual(status.body.reports.slice(0, 2).map((row) => row.result), ['ignored', 'delivered']);
});

test('"Delivered" from a delayed load passes through In Transit; "On the way" leaves the delay alone', async () => {
  const { id } = await dispatchedLoad();
  const token = await newLink(id);
  assert.equal((await call(admin, 'PATCH', `/api/admin/shipments/${id}/status`, { status: 'Exception' })).status, 200);
  const moving = await report(token, { clientId: clientId(), kind: 'on_the_way', lat: 41.5, lng: 69.4 });
  assert.equal(moving.body.result, 'on_the_way');
  assert.equal(await statusOf(id), 'Exception', '"On the way" does not clear a delay the office set');
  const tap = { clientId: clientId(), kind: 'delivered' };
  const done = await report(token, tap);
  assert.deepEqual(done.body.statuses, ['In Transit', 'Delivered']);
  assert.equal(await statusOf(id), 'Delivered');
  const kept = await sys(() => database.sql.all('SELECT result FROM driver_reports WHERE client_id = ?', [tap.clientId]));
  assert.deepEqual(kept.map((row) => row.result), ['delivered']);
});

test('a POD photo becomes the load\'s proof of delivery document, once', async () => {
  const { id } = await dispatchedLoad();
  const token = await newLink(id);
  const tap = clientId();
  const sent = await pod(token, jpeg('a'), 'image/jpeg', tap);
  assert.equal(sent.status, 201, sent.raw);
  assert.equal(sent.body.load.photos, 1);
  const again = await pod(token, jpeg('a'), 'image/jpeg', tap);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  const docs = await call(admin, 'GET', `/api/shipments/${id}/documents`);
  assert.equal(docs.status, 200);
  assert.equal(docs.body.documents.length, 1);
  assert.equal(docs.body.documents[0].type, 'pod');
  assert.match(docs.body.documents[0].filename, /^POD-driver-\d{12}\.jpg$/);
  assert.equal((await pod(token, Buffer.from('%PDF-1.4\n%%EOF'), 'application/pdf')).status, 415, 'photos only');
  assert.equal((await pod(token, png, 'image/jpeg')).status, 415, 'the bytes must match the type');
  assert.equal((await pod(token, jpeg('b'), 'image/jpeg', 'no')).status, 400, 'a tap needs its id');
  assert.equal((await pod(crypto.randomBytes(24).toString('hex'), jpeg('c'), 'image/jpeg')).status, 404);
  const second = await pod(token, png, 'image/png');
  assert.equal(second.status, 201, second.raw);
  assert.equal((await call(admin, 'GET', `/api/shipments/${id}/documents`)).body.documents.length, 2);
});

test('a link stops working when replaced, removed, expired or when the load is cancelled', async () => {
  const { id } = await dispatchedLoad();
  const first = await newLink(id);
  const second = await newLink(id);
  assert.equal((await call(null, 'GET', `/api/public/driver/${first}`)).status, 404, 'a new link replaces the old one');
  assert.equal((await call(null, 'GET', `/api/public/driver/${second}`)).status, 200);
  const removed = await call(admin, 'DELETE', `/api/shipments/${id}/driver-link`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, 1);
  assert.equal((await call(null, 'GET', `/api/public/driver/${second}`)).status, 404);
  assert.equal((await report(second, { clientId: clientId(), kind: 'loaded' })).status, 404);
  assert.equal(await statusOf(id), 'Dispatched');
  assert.equal((await call(admin, 'GET', `/api/shipments/${id}/driver-link`)).body.link, null);

  const third = await newLink(id);
  await sys(() => database.sql.run('UPDATE driver_links SET expires_at = ? WHERE shipment_id = ? AND revoked_at IS NULL', [new Date(Date.now() - 1000).toISOString(), num(id)]));
  assert.equal((await call(null, 'GET', `/api/public/driver/${third}`)).status, 404, 'expired');
  assert.equal((await call(admin, 'GET', `/api/shipments/${id}/driver-link`)).body.link.active, false);

  const fourth = await newLink(id);
  assert.equal((await call(admin, 'PATCH', `/api/admin/shipments/${id}/status`, { status: 'Cancelled' })).status, 200);
  assert.equal((await call(null, 'GET', `/api/public/driver/${fourth}`)).status, 404, 'cancelled');
  assert.equal((await pod(fourth, jpeg('x'), 'image/jpeg')).status, 404);
});

test('another company can neither make, see nor remove a driver link of this load', async () => {
  const { id } = await dispatchedLoad();
  const token = await newLink(id);
  assert.equal((await call(outsider, 'POST', `/api/shipments/${id}/driver-link`, {})).status, 404);
  assert.equal((await call(outsider, 'GET', `/api/shipments/${id}/driver-link`)).status, 404);
  assert.equal((await call(outsider, 'DELETE', `/api/shipments/${id}/driver-link`)).status, 404);
  assert.equal((await call(null, 'GET', `/api/public/driver/${token}`)).status, 200, 'the link still works');
  assert.equal((await call(null, 'POST', `/api/shipments/${id}/driver-link`, {})).status, 401);
});

test('one link sends at most 30 taps a minute', async () => {
  const { id } = await dispatchedLoad();
  const token = await newLink(id);
  const answers = [];
  for (let i = 0; i < 31; i += 1) answers.push((await report(token, { clientId: clientId(), kind: 'on_the_way', lat: 41 + i / 100, lng: 69 })).status);
  assert.deepEqual(answers.slice(0, 30), Array(30).fill(200));
  assert.equal(answers[30], 429);
});
