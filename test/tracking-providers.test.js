// Stage 3: container tracking providers (DCSA Track & Trace, Terminal49, ShipsGo) through one canonical event.
// Synthetic payloads only (no real provider is called). Covers: mapping, wrong signature / unknown key / a tenantId in
// the body, idempotency, out-of-order events, multi-leg matching, Delivered only by the confirmed mapping, retry and
// dead-letter in the job model, one provider switched off while the others and manual tracking keep working, secret
// rotation, and tokens never sent back.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-trk-'));
Object.assign(process.env, {
  NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 't.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false',
  JOBS_RETRY_BASE_SECONDS: '600', TRACKING_DCSA_ENABLED: 'true', TRACKING_TERMINAL49_ENABLED: 'true', TRACKING_SHIPSGO_ENABLED: 'false'
});

const database = require('../database');
const queue = require('../lib/job-queue');
const tracking = require('../integrations/tracking');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');
const { enableAllModules } = require('./helpers/modules');
const { db } = database;
const sql = { get: (text, params) => runAsSystem(() => database.sql.get(text, params)), all: (text, params) => runAsSystem(() => database.sql.all(text, params)), run: (text, params) => runAsSystem(() => database.sql.run(text, params)) };

let server; let base; let admin; let other; let otherTenantId;
const call = (cookie, method, url, body, headers = {}) => fetch(`${base}${url}`, {
  method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
});
const json = async (...args) => { const res = await call(...args); return { status: res.status, body: await res.json() }; };
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200, email);
  return res.headers.get('set-cookie').split(';')[0];
}

const SECRET = 'dcsa-shared-secret-0123456789abcdef';
const T49_SECRET = 't49-webhook-secret-0123456789abcdef';
const CONTAINER = 'MSCU1234566';
const sign = (secret, raw) => crypto.createHmac('sha256', secret).update(raw).digest('hex');
const keys = {};

// One webhook call, signed like the provider would.
async function deliver(provider, payload, { key = keys[provider], secret, header } = {}) {
  const raw = JSON.stringify(payload);
  const headers = {};
  if (provider === 'dcsa') headers['notification-signature'] = header || `sha256=${sign(secret || SECRET, raw)}`;
  if (provider === 'terminal49') headers['x-t49-webhook-signature'] = header || sign(secret || T49_SECRET, raw);
  const res = await call(null, 'POST', `/api/integrations/tracking/${provider}/webhook${key ? `?key=${key}` : ''}`, raw, headers);
  return res.status;
}

const dcsaEvent = (overrides = {}) => ({
  eventID: crypto.randomUUID(), eventType: 'EQUIPMENT', eventClassifierCode: 'ACT', equipmentEventTypeCode: 'LOAD',
  eventDateTime: '2026-12-05T10:00:00+04:00', equipmentReference: CONTAINER, emptyIndicatorCode: 'LADEN',
  eventLocation: { locationName: 'Poti Port', UNLocationCode: 'GEPTI', latitude: 42.15, longitude: 41.67 },
  transportCall: { UNLocationCode: 'GEPTI', modeOfTransport: 'VESSEL', exportVoyageNumber: '612E', vessel: { vesselName: 'MSC Aurora', vesselIMONumber: '9876543' } },
  documentReferences: [{ documentReferenceType: 'TRD', documentReferenceValue: 'BL-7788' }],
  ...overrides
});

let load; let legs;
before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('admin@veyra.ai', 'admin123');
  await call(admin, 'POST', '/api/platform/tenants', { companyName: 'Other Freight', adminName: 'Olga', adminEmail: 'olga@other.example', adminPassword: 'OtherPass2026' });
  other = await login('olga@other.example', 'OtherPass2026');
  await enableAllModules(base, other);
  otherTenantId = (await sql.get("SELECT id FROM tenants WHERE name = 'Other Freight'")).id;
  // A road → ocean → last-mile load. The ocean leg carries the container and ends at Hamburg (DEHAM).
  const created = await json(admin, 'POST', '/api/v2/shipments', {
    customer: 'Silk Road Foods', origin: 'Tashkent', destination: 'Hamburg', pickup: '2026-12-01', delivery: '2026-12-30', weight: 18000, equipment: 'Reefer',
    legs: [
      { mode: 'ROAD', origin: 'Tashkent', destination: 'Poti Port', reference: 'TRK-1' },
      { mode: 'OCEAN', origin: 'Poti Port', destination: 'Hamburg Port', reference: 'BKG-1', details: { containerNo: CONTAINER, billOfLading: 'BL-7788', portOfLoading: 'Poti (GEPTI)', portOfDischarge: 'Hamburg DEHAM' } },
      { mode: 'LAST_MILE', origin: 'Hamburg Port', destination: 'Hamburg warehouse', reference: 'LM-1' }
    ]
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  load = created.body.shipment;
  legs = created.body.legs;
  // The same container on another company's load: it must never be touched by this company's webhooks.
  const theirs = await json(other, 'POST', '/api/v2/shipments', {
    customer: 'Their Co', origin: 'Poti', destination: 'Hamburg', pickup: '2026-12-01', delivery: '2026-12-30', weight: 1000, equipment: 'Dry Van',
    legs: [{ mode: 'OCEAN', origin: 'Poti Port', destination: 'Hamburg Port', reference: 'X-1', details: { containerNo: CONTAINER } }]
  });
  assert.equal(theirs.status, 201, JSON.stringify(theirs.body));
});
after(async () => {
  await queue.idle();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const legRow = (id) => sql.get('SELECT status, last_location AS lastLocation, eta FROM shipment_legs WHERE id = ?', [id]);
const eventRow = (provider, id) => sql.get('SELECT status, leg_id AS legId, shipment_id AS shipmentId, note, tenant_id AS tenantId FROM tracking_events WHERE provider = ? AND provider_event_id = ?', [provider, id]);
const shipmentId = () => Number(String(load.id).replace('SHP-', ''));

test('mapping: DCSA, Terminal49 and ShipsGo payloads become the same canonical event', () => {
  const ctx = { rawPayloadRef: 'payload:1', receivedAt: '2026-12-05T07:00:00Z' };
  const fromDcsa = tracking.get('dcsa').parse([dcsaEvent({ eventID: 'd-1' })], ctx).events[0];
  assert.deepEqual(
    { ...fromDcsa, transportCall: undefined },
    { provider: 'dcsa', providerEventId: 'd-1', eventType: 'EQUIPMENT', eventClassifierCode: 'ACT', eventCode: 'LOAD', shipmentId: null, legId: null,
      eventTime: '2026-12-05T06:00:00Z', receivedAt: '2026-12-05T07:00:00Z', location: 'Poti Port (GEPTI)', latitude: 42.15, longitude: 41.67, transportCall: undefined,
      equipmentReference: CONTAINER, sourceReference: 'BL-7788', rawPayloadRef: 'payload:1', emptyIndicatorCode: 'LADEN', reading: null });
  assert.deepEqual(fromDcsa.transportCall, { vesselName: 'MSC Aurora', vesselIMO: '9876543', voyage: '612E', unLocationCode: 'GEPTI', facilityCode: null, modeOfTransport: 'VESSEL' });

  const t49 = tracking.get('terminal49').parse({
    data: { id: 'n-1', type: 'webhook_notification', attributes: { event: 'container.transport.vessel_departed' }, relationships: { reference_object: { data: { id: 'te-1', type: 'transport_event' } } } },
    included: [
      { id: 'te-1', type: 'transport_event', attributes: { timestamp: '2026-12-06T08:00:00Z', location_locode: 'GEPTI', voyage_number: '612E' },
        relationships: { container: { data: { id: 'c-1' } }, shipment: { data: { id: 's-1' } }, location: { data: { id: 'p-1' } } } },
      { id: 'c-1', type: 'container', attributes: { number: CONTAINER } },
      { id: 's-1', type: 'shipment', attributes: { bill_of_lading_number: 'BL-7788' } },
      { id: 'p-1', type: 'port', attributes: { name: 'Poti', code: 'GEPTI' } }
    ]
  }, ctx).events[0];
  assert.equal(t49.providerEventId, 'te-1');
  assert.deepEqual([t49.eventType, t49.eventCode, t49.eventClassifierCode, t49.eventTime, t49.equipmentReference, t49.sourceReference, t49.location],
    ['TRANSPORT', 'DEPA', 'ACT', '2026-12-06T08:00:00Z', CONTAINER, 'BL-7788', 'Poti (GEPTI)']);

  const sg = tracking.get('shipsgo').parse({ containerNumber: CONTAINER, blReferenceNo: 'BL-7788', movements: [
    { event: 'Loaded', eventDate: '2026-12-05T06:00:00Z', location: 'Poti', locode: 'GEPTI', vessel: 'MSC Aurora', actual: true },
    { event: 'Arrival', eventDate: '2026-12-20T06:00:00Z', location: 'Hamburg', locode: 'DEHAM', actual: false },
    { event: 'Teleported', eventDate: '2026-12-20T06:00:00Z' }
  ] }, ctx);
  assert.deepEqual(sg.events.map((e) => [e.eventType, e.eventCode, e.eventClassifierCode]), [['EQUIPMENT', 'LOAD', 'ACT'], ['TRANSPORT', 'ARRI', 'EST']]);
  assert.equal(sg.errors.length, 1, 'an unknown movement is reported, not guessed');
  assert.equal(sg.events[0].providerEventId, tracking.get('shipsgo').parse({ containerNumber: CONTAINER, movements: [{ event: 'Loaded', eventDate: '2026-12-05T06:00:00Z', locode: 'GEPTI' }] }, ctx).events[0].providerEventId,
    'the same movement sent again has the same id');

  // No time zone, no container and no reference: refused, never guessed.
  assert.equal(tracking.get('dcsa').parse([dcsaEvent({ eventDateTime: '2026-12-05 10:00' })], ctx).errors.length, 1);
  assert.equal(tracking.get('dcsa').parse([dcsaEvent({ equipmentReference: null, documentReferences: [] })], ctx).errors.length, 1);
});

test('connecting a provider: secrets are stored encrypted and never sent back; the webhook key is shown once', async () => {
  const missing = await json(admin, 'PUT', '/api/settings/tracking/dcsa', {});
  assert.equal(missing.status, 400, 'a signing provider needs its secret');
  const short = await json(admin, 'PUT', '/api/settings/tracking/dcsa', { signingSecret: 'short' });
  assert.equal(short.status, 400);
  const created = await json(admin, 'PUT', '/api/settings/tracking/dcsa', { signingSecret: SECRET, apiToken: 'dcsa-api-token-abcdefghijklmnop' });
  assert.equal(created.status, 201);
  assert.match(created.body.webhookKey, /^trk_[a-f0-9]{48}$/);
  assert.match(created.body.webhookUrl, /\/api\/integrations\/tracking\/dcsa\/webhook\?key=trk_/);
  keys.dcsa = created.body.webhookKey;
  const t49 = await json(admin, 'PUT', '/api/settings/tracking/terminal49', { signingSecret: T49_SECRET });
  keys.terminal49 = t49.body.webhookKey;
  const sg = await json(admin, 'PUT', '/api/settings/tracking/shipsgo', { apiToken: 'shipsgo-token-abcdefghijklmnop' });
  assert.equal(sg.status, 201, 'ShipsGo needs no signing secret (key only)');
  keys.shipsgo = sg.body.webhookKey;

  const listed = await call(admin, 'GET', '/api/settings/tracking');
  const text = await listed.text();
  for (const secret of [SECRET, T49_SECRET, 'dcsa-api-token-abcdefghijklmnop', 'shipsgo-token-abcdefghijklmnop', keys.dcsa]) assert.ok(!text.includes(secret), 'no secret or key in the settings');
  const dcsa = JSON.parse(text).providers.find((item) => item.provider === 'dcsa');
  assert.deepEqual([dcsa.connected, dcsa.enabled, dcsa.hasApiToken, dcsa.hasSigningSecret, dcsa.serverEnabled], [true, true, true, true, true]);
  const stored = await sql.get("SELECT secrets FROM tracking_connections WHERE provider = 'dcsa'");
  assert.ok(!stored.secrets.includes(SECRET) && !stored.secrets.includes('dcsa-api-token'), 'stored encrypted');
  const changed = await json(admin, 'PUT', '/api/settings/tracking/dcsa', { enabled: true });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.webhookKey, undefined, 'the key is not shown again');
});

test('the webhook refuses an unknown key and a wrong signature, and ignores a tenantId in the body', async () => {
  const event = dcsaEvent();
  assert.equal(await deliver('dcsa', [event], { key: null }), 401, 'no key');
  assert.equal(await deliver('dcsa', [event], { key: `trk_${'0'.repeat(48)}` }), 401, 'unknown key');
  assert.equal(await deliver('dcsa', [event], { key: keys.terminal49 }), 401, 'another provider\'s key');
  assert.equal(await deliver('dcsa', [event], { secret: 'not-the-secret-0123456789' }), 401, 'wrong signature');
  assert.equal(await deliver('dcsa', [event], { header: 'sha256=zz' }), 401, 'malformed signature');
  assert.equal(await deliver('nope', [event], { key: keys.dcsa }), 404, 'unknown provider');
  await queue.idle();
  assert.ok(!(await eventRow('dcsa', event.eventID)), 'nothing was stored');

  // A body that names the other company: the event still belongs only to the key's company.
  const spoof = { tenantId: otherTenantId, events: [dcsaEvent({ eventType: 'TRANSPORT', transportEventTypeCode: 'ARRI', eventClassifierCode: 'EST', equipmentEventTypeCode: undefined, eventDateTime: '2026-12-20T06:00:00Z' })] };
  assert.equal(await deliver('dcsa', spoof), 202);
  await queue.idle();
  const row = await eventRow('dcsa', spoof.events[0].eventID);
  assert.equal(row.tenantId, 1);
  assert.equal(row.legId, legs[1].id, 'attached to this company\'s ocean leg (multi-leg: the container belongs to the ocean leg)');
  assert.equal((await sql.get('SELECT COUNT(*) AS n FROM tracking_events WHERE tenant_id = ?', [otherTenantId])).n, 0);
  assert.equal((await legRow(legs[1].id)).eta, '2026-12-20 06:00:00', 'an estimated arrival sets the ETA only');
});

test('an actual loading moves the booked ocean leg to In Transit only through the leg rules; a duplicate does nothing', async () => {
  // The road leg is still Planned: the ocean leg may not start before it. Stored, not forced.
  await json(admin, 'POST', `/api/v2/legs/${legs[1].id}/status`, { status: 'Booked' });
  const early = dcsaEvent({ eventDateTime: '2026-12-04T09:00:00Z' });
  assert.equal(await deliver('dcsa', [early]), 202);
  await queue.idle();
  assert.equal((await legRow(legs[1].id)).status, 'Booked');
  assert.match((await eventRow('dcsa', early.eventID)).note, /leg not moved/);

  for (const status of ['Booked', 'In Transit', 'Delivered']) assert.equal((await json(admin, 'POST', `/api/v2/legs/${legs[0].id}/status`, { status })).status, 200);
  const load1 = dcsaEvent({ eventDateTime: '2026-12-05T10:00:00Z' });
  assert.equal(await deliver('dcsa', [load1]), 202);
  await queue.idle();
  assert.equal((await eventRow('dcsa', load1.eventID)).status, 'applied');
  assert.deepEqual(await legRow(legs[1].id), { status: 'In Transit', lastLocation: 'Poti Port (GEPTI)', eta: '2026-12-20 06:00:00' });
  const positions = async () => (await sql.get("SELECT COUNT(*) AS n FROM tracking_updates WHERE leg_id = ? AND source = 'dcsa'", [legs[1].id])).n;
  const before = await positions();
  // The same event again (same provider + providerEventId), even inside another payload: stored once, applied once.
  assert.equal(await deliver('dcsa', [load1]), 202);
  assert.equal(await deliver('dcsa', { events: [load1] }), 202);
  await queue.idle();
  assert.equal((await sql.get('SELECT COUNT(*) AS n FROM tracking_events WHERE provider = ? AND provider_event_id = ?', ['dcsa', load1.eventID])).n, 1);
  assert.equal(await positions(), before);
});

test('an older event arriving late is stale and changes nothing', async () => {
  const newer = dcsaEvent({ eventType: 'TRANSPORT', transportEventTypeCode: 'DEPA', equipmentEventTypeCode: undefined, eventDateTime: '2026-12-06T12:00:00Z',
    eventLocation: { locationName: 'Black Sea', UNLocationCode: null } });
  assert.equal(await deliver('dcsa', [newer]), 202);
  await queue.idle();
  assert.equal((await legRow(legs[1].id)).lastLocation, 'Black Sea');
  const late = dcsaEvent({ eventType: 'EQUIPMENT', equipmentEventTypeCode: 'GTIN', eventDateTime: '2026-12-05T01:00:00Z', eventLocation: { locationName: 'Poti gate', UNLocationCode: 'GEPTI' } });
  assert.equal(await deliver('dcsa', [late]), 202);
  await queue.idle();
  assert.equal((await eventRow('dcsa', late.eventID)).status, 'stale');
  assert.deepEqual(await legRow(legs[1].id), { status: 'In Transit', lastLocation: 'Black Sea', eta: '2026-12-20 06:00:00' }, 'the newer position stays');
});

test('Delivered only by the confirmed mapping: a Terminal49 discharge does not deliver; a DCSA actual discharge at the port of discharge does', async () => {
  const t49 = {
    data: { id: 'n-77', type: 'webhook_notification', attributes: { event: 'container.transport.vessel_discharged' }, relationships: { reference_object: { data: { id: 'te-77' } } } },
    included: [
      { id: 'te-77', type: 'transport_event', attributes: { timestamp: '2026-12-19T08:00:00Z', location_locode: 'DEHAM' }, relationships: { container: { data: { id: 'c-77' } } } },
      { id: 'c-77', type: 'container', attributes: { number: CONTAINER } }
    ]
  };
  assert.equal(await deliver('terminal49', t49), 202);
  await queue.idle();
  assert.equal((await eventRow('terminal49', 'te-77')).status, 'applied');
  assert.equal((await legRow(legs[1].id)).status, 'In Transit', 'no Terminal49 event delivers');
  // A DCSA discharge somewhere else (transshipment) does not deliver either.
  const elsewhere = dcsaEvent({ equipmentEventTypeCode: 'DISC', eventDateTime: '2026-12-10T08:00:00Z', eventLocation: { locationName: 'Piraeus', UNLocationCode: 'GRPIR' }, transportCall: { UNLocationCode: 'GRPIR' } });
  assert.equal(await deliver('dcsa', [elsewhere]), 202);
  // An estimated discharge at Hamburg does not deliver.
  const estimated = dcsaEvent({ equipmentEventTypeCode: 'DISC', eventClassifierCode: 'EST', eventDateTime: '2026-12-20T08:00:00Z', eventLocation: { locationName: 'Hamburg', UNLocationCode: 'DEHAM' }, transportCall: { UNLocationCode: 'DEHAM' } });
  assert.equal(await deliver('dcsa', [estimated]), 202);
  await queue.idle();
  assert.equal((await legRow(legs[1].id)).status, 'In Transit');
  const discharged = dcsaEvent({ equipmentEventTypeCode: 'DISC', eventDateTime: '2026-12-20T08:00:00Z', eventLocation: { locationName: 'Hamburg', UNLocationCode: 'DEHAM' }, transportCall: { UNLocationCode: 'DEHAM' } });
  assert.equal(await deliver('dcsa', [discharged]), 202);
  await queue.idle();
  assert.equal((await legRow(legs[1].id)).status, 'Delivered');
  assert.equal((await legRow(legs[2].id)).status, 'Planned', 'the next leg is not touched');
  const events = await json(admin, 'GET', `/api/shipments/${load.id}/tracking-events`);
  assert.equal(events.status, 200);
  assert.ok(events.body.events.length >= 6);
  assert.ok(events.body.events.every((event) => event.shipmentId === load.id));
  assert.equal((await json(other, 'GET', `/api/shipments/${load.id}/tracking-events`)).status, 404, 'another company cannot read them');
});

test('retry and dead-letter: a database fault is retried; an unreadable payload is dead and visible in Background jobs', async () => {
  const original = database.findTrackingTargets;
  let failures = 1;
  database.findTrackingTargets = async (...args) => {
    if (failures > 0) { failures -= 1; throw new Error('database is busy'); }
    return original(...args);
  };
  const event = dcsaEvent({ eventType: 'TRANSPORT', transportEventTypeCode: 'ARRI', eventClassifierCode: 'EST', equipmentEventTypeCode: undefined, eventDateTime: '2026-12-28T06:00:00Z', equipmentReference: 'TGHU9999990', documentReferences: [] });
  try {
    assert.equal(await deliver('dcsa', [event]), 202);
    await queue.idle();
  } finally {
    database.findTrackingTargets = original;
  }
  const job = await sql.get("SELECT id, status, attempts, last_error AS lastError FROM jobs WHERE kind = 'tracking.webhook' ORDER BY id DESC LIMIT 1");
  assert.deepEqual([job.status, job.attempts, job.lastError], ['queued', 1, 'database is busy'], 'waits for a retry');
  await sql.run("UPDATE jobs SET run_at = datetime('now', '-1 seconds') WHERE id = ?", [job.id]);
  await queue.idle();
  assert.equal((await sql.get('SELECT status FROM jobs WHERE id = ?', [job.id])).status, 'done');
  assert.equal((await eventRow('dcsa', event.eventID)).status, 'unmatched', 'no open load has this container: stored, not guessed');

  // JSON, but not a DCSA notification: retrying cannot help, so it is dead at once.
  assert.equal(await deliver('dcsa', { hello: 'world' }), 202);
  await queue.idle();
  const dead = await json(admin, 'GET', '/api/jobs?status=dead');
  const listed = dead.body.jobs.find((item) => item.kind === 'tracking.webhook');
  assert.ok(listed, 'visible in Background jobs');
  assert.match(listed.lastError, /could not be mapped|JSON array/);
  assert.equal((await json(admin, 'POST', `/api/jobs/${listed.id}/retry`)).status, 200, 'can be retried by hand');
  // Correctly signed bytes that are not JSON: refused at the door (400), nothing queued.
  const raw = '{not json';
  const res = await call(null, 'POST', `/api/integrations/tracking/dcsa/webhook?key=${keys.dcsa}`, raw, { 'notification-signature': `sha256=${sign(SECRET, raw)}` });
  assert.equal(res.status, 400);
});

test('a provider switched off on the server answers 404; the others and manual tracking keep working; ShipsGo works by key only', async () => {
  const shipsgo = { containerNumber: CONTAINER, movements: [{ id: 'sg-1', event: 'Gate out', eventDate: '2026-12-21T09:00:00Z', location: 'Hamburg', locode: 'DEHAM' }] };
  assert.equal(await deliver('shipsgo', shipsgo), 404, 'TRACKING_SHIPSGO_ENABLED is off');
  const settings = await json(admin, 'GET', '/api/settings/tracking');
  assert.equal(settings.body.providers.find((item) => item.provider === 'shipsgo').serverEnabled, false);
  assert.equal(await deliver('terminal49', { data: { id: 'n-2', type: 'webhook_notification', attributes: { event: 'unknown.event' } } }), 202, 'Terminal49 still works');
  assert.equal((await json(admin, 'POST', `/api/v2/legs/${legs[2].id}/status`, { status: 'Booked' })).status, 200);
  assert.equal((await json(admin, 'POST', `/api/v2/legs/${legs[2].id}/tracking`, { location: 'Hamburg ring road' })).status, 201, 'manual tracking works');

  process.env.TRACKING_SHIPSGO_ENABLED = 'true';
  try {
    assert.equal(await deliver('shipsgo', shipsgo, { key: `trk_${'1'.repeat(48)}` }), 401);
    assert.equal(await deliver('shipsgo', shipsgo), 202);
    await queue.idle();
    assert.ok(await eventRow('shipsgo', 'sg-1'));
  } finally {
    process.env.TRACKING_SHIPSGO_ENABLED = 'false';
  }
  // A company that switched its own connection off: refused like an unknown key.
  await json(admin, 'PUT', '/api/settings/tracking/terminal49', { enabled: false });
  assert.equal(await deliver('terminal49', { data: { id: 'n-3', type: 'webhook_notification', attributes: { event: 'x' } } }), 401);
});

test('rotation: a new signing secret works at once and the previous one only during the grace time; a new key replaces the old one', async () => {
  const NEW = 'dcsa-new-secret-abcdefghijklmnopqrstu';
  const rotated = await json(admin, 'POST', '/api/settings/tracking/dcsa/rotate', { what: 'secret', signingSecret: NEW });
  assert.equal(rotated.status, 200);
  assert.ok(!JSON.stringify(rotated.body).includes(NEW));
  const probe = () => dcsaEvent({ eventType: 'TRANSPORT', transportEventTypeCode: 'ARRI', eventClassifierCode: 'EST', equipmentEventTypeCode: undefined, eventDateTime: '2026-12-28T06:00:00Z' });
  assert.equal(await deliver('dcsa', [probe()], { secret: NEW }), 202);
  assert.equal(await deliver('dcsa', [probe()], { secret: SECRET }), 202, 'the previous secret still works during the grace time');
  await sql.run("UPDATE tracking_connections SET secret_rotated_at = datetime('now', '-30 days') WHERE provider = 'dcsa'");
  assert.equal(await deliver('dcsa', [probe()], { secret: SECRET }), 401, 'and not after it');
  assert.equal(await deliver('dcsa', [probe()], { secret: NEW }), 202);

  const old = keys.dcsa;
  const newKey = await json(admin, 'POST', '/api/settings/tracking/dcsa/rotate', { what: 'key' });
  assert.match(newKey.body.webhookKey, /^trk_/);
  assert.equal(await deliver('dcsa', [probe()], { key: old, secret: NEW }), 401, 'the old key stops at once');
  assert.equal(await deliver('dcsa', [probe()], { key: newKey.body.webhookKey, secret: NEW }), 202);
  assert.equal((await json(admin, 'DELETE', '/api/settings/tracking/dcsa')).status, 200);
  assert.equal(await deliver('dcsa', [probe()], { key: newKey.body.webhookKey, secret: NEW }), 401, 'disconnected');
  await queue.idle();
});
