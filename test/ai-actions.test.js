// Step 2: the three AI actions (Analyse document, Check delay impact, Prepare customer message), the VAULT page and
// the AI activity log. The agents are unchanged; these tests check the new orchestration around them. No real AI
// provider is called: a fake Gemini answers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-ai-actions-'));
process.env.NODE_ENV = 'development';
process.env.DATABASE_PATH = path.join(dir, 'a.db');
process.env.PORT = '0';
process.env.BCRYPT_COST = '10';
process.env.API_RATE_LIMIT_MAX = '5000';
process.env.WEIGHT_UNIT = 'kg';
process.env.GEMINI_API_KEY = 'AIzaActionsTestKey0123456789abcdefghijkl';
process.env.DOCUMENT_STORAGE = 'database';
delete process.env.GEMINI_MODEL;

const { app, initialize } = require('../server');
const database = require('../database');
const aiGateway = require('../ai/gateway');
const nexus = require('../agents/nexus');
const { delayImpact } = require('../lib/legs');
const { reviewRows, levelOf } = require('../lib/document-review');
const { validateShape, CMR_SCHEMA } = require('../ai/schema');

let server;
let base;
let admin;
let operator;
let other;
let loadId;
let docId;

const call = (cookie, method, url, body) => fetch(`${base}${url}`, {
  method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined
});
const json = async (cookie, method, url, body) => {
  const res = await call(cookie, method, url, body);
  return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
};
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}
const pdf = (marker) => Buffer.concat([Buffer.from(`%PDF-1.4\n% ${marker}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`), Buffer.alloc(64, 1)]);
const upload = (cookie, shipment, bytes, { type = 'cmr', mime = 'application/pdf', name = 'cmr.pdf' } = {}) => fetch(
  `${base}/api/shipments/${shipment}/documents?type=${type}&filename=${encodeURIComponent(name)}`,
  { method: 'POST', headers: { 'content-type': mime, cookie }, body: bytes }
);

const CMR = {
  consignor: 'Navoiy Textile', consignee: 'Almaty Trade', carrier: 'Silk Road Trucks', placeOfLoading: 'Tashkent', placeOfDelivery: 'Almaty',
  date: '2030-05-10', truckPlate: '01A123BC', grossWeight: '18000', weightUnit: 'kg', packages: 33, goods: 'Cotton yarn', signedByConsignee: null, notes: null,
  fieldConfidence: { consignor: 0.97, placeOfLoading: 0.95, placeOfDelivery: 0.9, grossWeight: 0.62, truckPlate: 0.3, date: 0.99 }
};
function fakeGemini(answer = CMR) {
  const requests = [];
  aiGateway.setTransport(async (url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ modelVersion: 'gemini-2.5-flash-lite', candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }], usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 90 } }), { status: 200 });
  });
  return requests;
}

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('admin@veyra.ai', 'admin123');
  operator = await login('demo@veyra.ai', 'demo123');
  const created = await call(admin, 'POST', '/api/platform/tenants', { companyName: 'Actions Other', adminName: 'Ao', adminEmail: 'ao@actions.example', adminPassword: 'actions-other-pass-1', plan: 'growth' });
  assert.equal(created.status, 201);
  other = await login('ao@actions.example', 'actions-other-pass-1');
  // Documents are only read when a person asks, so the tests see exactly what each action does.
  assert.equal((await call(admin, 'PUT', '/api/settings/automations', { readDocuments: false })).status, 200);
  const load = await json(admin, 'POST', '/api/shipments', { customer: 'Navoiy Textile', customerPhone: '+998 90 111 22 33', origin: 'Tashkent', destination: 'Almaty', pickup: '2030-05-10', delivery: '2030-05-12', weight: 18000, equipment: 'Reefer' });
  assert.equal(load.status, 201);
  loadId = load.body.shipment.id;
  const res = await upload(admin, loadId, pdf('actions'));
  assert.equal(res.status, 201);
  docId = (await res.json()).document.id;
  await nexus.idle();
});

after(async () => {
  await nexus.idle();
  aiGateway.setTransport(null);
  await new Promise((r) => server.close(r));
  await new Promise((r) => database.db.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 1. Analyse document ---------------- */

test('confidence: below 85% is yellow, below 50% or against the load is red; an answer without it is still accepted', () => {
  assert.equal(levelOf(0.9, { status: 'ok' }), 'ok');
  assert.equal(levelOf(0.84, null), 'warn');
  assert.equal(levelOf(0.49, null), 'bad');
  assert.equal(levelOf(0.99, { status: 'mismatch' }), 'bad', 'the load disagrees, however sure the reader is');
  assert.equal(levelOf(null, null), 'unknown');
  assert.equal(validateShape(CMR, CMR_SCHEMA).ok, true);
  const { fieldConfidence, ...old } = CMR;
  assert.equal(validateShape(old, CMR_SCHEMA).ok, true, 'older answers without fieldConfidence still pass');
  assert.equal(validateShape({ ...CMR, fieldConfidence: { grossWeight: 7 } }, CMR_SCHEMA).ok, false);
  assert.equal(validateShape({ ...CMR, fieldConfidence: [] }, CMR_SCHEMA).ok, false);
  const rows = reviewRows({ grossWeight: 18000, weightUnit: 'kg', fieldConfidence: { grossWeight: 0.6 } }, { checks: [{ field: 'weight', status: 'ok' }] });
  assert.equal(rows.find((row) => row.key === 'grossWeight').level, 'warn');
});

test('analyse: the fields come back with their certainty and colour, next to the original; NOTHING is saved', async () => {
  const requests = fakeGemini();
  const before = (await json(admin, 'GET', `/api/shipments/${loadId}/documents`)).body.documents[0];
  const res = await json(admin, 'POST', `/api/shipments/${loadId}/documents/${docId}/analyze`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(requests.length, 1, 'one model call through the gateway');
  assert.match(requests[0].systemInstruction.parts[0].text, /fieldConfidence/);
  assert.equal(res.body.saved, false);
  const row = (key) => res.body.rows.find((item) => item.key === key);
  assert.equal(row('consignor').level, 'ok');
  assert.equal(row('consignor').confidence, 0.97);
  assert.equal(row('grossWeight').level, 'warn', '62% sure: yellow');
  assert.equal(row('truckPlate').level, 'bad', '30% sure: red');
  assert.equal(row('placeOfDelivery').level, 'ok');
  assert.equal(res.body.threshold, 0.85);
  const after = (await json(admin, 'GET', `/api/shipments/${loadId}/documents`)).body.documents[0];
  assert.deepEqual([after.extractionStatus, after.extracted], [before.extractionStatus, before.extracted], 'not written to the database');

  // The original is shown inline in VEYRA's own window only.
  const inline = await call(admin, 'GET', `/api/shipments/${loadId}/documents/${docId}/file?inline=1`);
  assert.equal(inline.status, 200);
  assert.match(inline.headers.get('content-disposition'), /^inline/);
  assert.equal(inline.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(inline.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(inline.headers.get('content-security-policy'), /default-src 'none'/);
  const download = await call(admin, 'GET', `/api/shipments/${loadId}/documents/${docId}/file`);
  assert.match(download.headers.get('content-disposition'), /^attachment/);
  assert.equal(download.headers.get('x-frame-options'), 'DENY', 'other pages still cannot be framed');
  assert.match((await call(admin, 'GET', '/')).headers.get('content-security-policy'), /frame-ancestors 'none'/);
});

test('save: only what the person checked is written, with who and when; values the rules cannot accept are refused', async () => {
  const bad = await json(admin, 'PUT', `/api/shipments/${loadId}/documents/${docId}/confirm`, { fields: { ...CMR, fieldConfidence: undefined, grossWeight: 'about eighteen', date: '2030-02-31' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'FIELDS_INVALID');
  assert.deepEqual(bad.body.fields.sort(), ['date', 'grossWeight']);
  assert.equal((await json(admin, 'PUT', `/api/shipments/${loadId}/documents/${docId}/confirm`, { fields: { mystery: 1 } })).status, 400);
  assert.equal((await json(admin, 'PUT', `/api/shipments/${loadId}/documents/${docId}/confirm`, { fields: [] })).status, 400);

  const { fieldConfidence, ...checked } = CMR;
  const saved = await json(admin, 'PUT', `/api/shipments/${loadId}/documents/${docId}/confirm`, { fields: { ...checked, truckPlate: '01 A 123 BC', grossWeight: '18,0', weightUnit: 't', signedByConsignee: 'true' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.saved, true);
  const doc = (await json(admin, 'GET', `/api/shipments/${loadId}/documents`)).body.documents[0];
  assert.equal(doc.extractionStatus, 'done');
  assert.equal(doc.extracted.truckPlate, '01 A 123 BC');
  assert.equal(doc.extracted.grossWeight, 18000);
  assert.equal(doc.extracted.signedByConsignee, true);
  assert.equal(doc.extracted.confirmed.by, 'Alex Carter');
  assert.ok(doc.extracted.confirmed.at);
  assert.equal(doc.extracted.fieldConfidence, undefined, 'a checked value is the person\'s, not the reader\'s');
  assert.equal(doc.comparison.mismatches, 0);
  const audit = (await json(admin, 'GET', '/api/audit')).body.entries.filter((entry) => entry.action === 'document.confirm');
  assert.equal(audit.length, 1);
});

test('analyse: permissions, plan, consent and company are respected', async () => {
  const requests = fakeGemini();
  assert.equal((await call(other, 'POST', `/api/shipments/${loadId}/documents/${docId}/analyze`)).status, 404, 'another company');
  assert.equal((await call(other, 'PUT', `/api/shipments/${loadId}/documents/${docId}/confirm`, { fields: {} })).status, 404);
  assert.equal((await call(other, 'GET', `/api/shipments/${loadId}/documents/${docId}/file?inline=1`)).status, 404);
  assert.equal((await call(null, 'POST', `/api/shipments/${loadId}/documents/${docId}/analyze`)).status, 401);
  assert.equal(requests.length, 0);
  // Consent off: no call.
  assert.equal((await call(admin, 'PUT', '/api/settings/ai-consent', { consent: false })).status, 200);
  const refused = await json(admin, 'POST', `/api/shipments/${loadId}/documents/${docId}/analyze`);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'AI_CONSENT_REQUIRED');
  assert.equal(requests.length, 0);
  assert.equal((await call(admin, 'PUT', '/api/settings/ai-consent', { consent: true })).status, 200);
  // A paper that cannot be read.
  const otherDoc = await (await upload(admin, loadId, pdf('other-type'), { type: 'other', name: 'misc.pdf' })).json();
  assert.equal((await call(admin, 'POST', `/api/shipments/${loadId}/documents/${otherDoc.document.id}/analyze`)).status, 400);
});

/* ---------------- 2. Check delay impact ---------------- */

test('delay impact rules: a late leg moves the legs after it, the warehouse days and the last-mile windows', () => {
  const now = new Date('2030-05-05T00:00:00Z');
  const legs = [
    { id: 1, sequence: 1, mode: 'OCEAN', status: 'In Transit', scheduledPickup: '2030-05-01T00:00', scheduledDelivery: '2030-05-10T00:00', eta: '2030-05-12T00:00' },
    { id: 2, sequence: 2, mode: 'WAREHOUSE', status: 'Planned', scheduledPickup: '2030-05-10T06:00', scheduledDelivery: '2030-05-12T06:00' },
    { id: 3, sequence: 3, mode: 'LAST_MILE', status: 'Planned', scheduledPickup: '2030-05-12T08:00', scheduledDelivery: '2030-05-12T18:00' }
  ];
  const stops = [{ legId: 3, status: 'Pending', windowTo: '2030-05-12T12:00', address: 'Shop 1' }, { legId: 3, status: 'Pending', windowTo: '2030-05-20T12:00', address: 'Shop 2' }];
  const result = delayImpact(legs, { now, stops });
  assert.equal(result.delayed, true);
  assert.deepEqual([result.cause.sequence, result.cause.hours], [1, 48]);
  assert.equal(result.legs[1].startShiftHours, 42);
  assert.equal(result.legs[2].startShiftHours, 40);
  assert.ok(result.warnings.some((line) => /Leg 3/.test(line) && /1 delivery window\(s\) would be missed: Shop 1/.test(line)));
  // A warehouse stay already received: extra storage days and their charge.
  const stays = { 2: { legId: 2, receivedAt: '2030-05-10 06:00:00', freeDays: 2, dailyRate: 40, currency: 'USD' } };
  const later = delayImpact([{ ...legs[0], eta: '2030-05-15T00:00' }, legs[1], legs[2]], { now, stays });
  assert.ok(later.legs[1].effects.some((line) => /about 5 more day\(s\)/.test(line) && /extra storage about 200 USD/.test(line)), later.legs[1].effects.join(' | '));
  // Nothing late: nothing to warn about.
  const onTime = delayImpact([{ ...legs[0], eta: '2030-05-09T20:00' }, legs[1], legs[2]], { now });
  assert.equal(onTime.delayed, false);
  assert.deepEqual(onTime.warnings, []);
  // A delivered leg passes no delay on; a cancelled one is skipped.
  const delivered = delayImpact([{ ...legs[0], status: 'Delivered' }, legs[1]], { now });
  assert.equal(delivered.delayed, false);
  assert.equal(delayImpact([{ ...legs[0], status: 'Cancelled' }, legs[1]], { now }).legs.length, 1);
});

test('delay impact API: read only; confirming the warning makes ONE follow-up task; other companies see nothing', async () => {
  const carrier = (await json(admin, 'POST', '/api/carriers', { name: 'Impact Shipping', mode: 'Truckload', phone: '+1 214 555 0199' })).body.carrier.id;
  const created = await json(admin, 'POST', '/api/v2/shipments', {
    customer: 'Impact Foods', origin: 'Tashkent', destination: 'Hamburg', pickup: '2030-12-01', delivery: '2030-12-30', weight: 18000, equipment: 'Reefer',
    legs: [
      { mode: 'ROAD', origin: 'Tashkent', destination: 'Poti Port', carrierId: carrier, scheduledPickup: '2030-12-01T08:00', scheduledDelivery: '2030-12-05T18:00' },
      { mode: 'OCEAN', origin: 'Poti Port', destination: 'Hamburg Port', carrierId: carrier, scheduledPickup: '2030-12-06T06:00', scheduledDelivery: '2030-12-20T18:00' }
    ]
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.shipment.id;
  const road = created.body.legs[0];
  // On plan: nothing to confirm.
  const calm = await json(admin, 'GET', `/api/shipments/${id}/delay-impact`);
  assert.equal(calm.status, 200);
  assert.equal(calm.body.multi, true);
  assert.equal((await json(admin, 'POST', `/api/shipments/${id}/delay-impact/confirm`)).status, 409);
  // The road leg runs late (ETA two days after its plan).
  assert.equal((await json(admin, 'POST', `/api/v2/legs/${road.id}/status`, { status: 'Booked' })).status, 200);
  assert.equal((await json(admin, 'POST', `/api/v2/legs/${road.id}/status`, { status: 'In Transit' })).status, 200);
  assert.equal((await json(admin, 'POST', `/api/v2/legs/${road.id}/tracking`, { location: 'Baku', eta: '2030-12-07T18:00Z' })).status, 201);
  const impact = await json(admin, 'GET', `/api/shipments/${id}/delay-impact`);
  assert.equal(impact.body.delayed, true);
  assert.equal(impact.body.cause.sequence, 1);
  assert.equal(impact.body.cause.hours, 48);
  assert.ok(impact.body.legs[1].startShiftHours > 0, 'the ocean leg starts later');
  assert.ok(impact.body.warnings.some((line) => /Leg 2/.test(line)));
  const legsBefore = JSON.stringify((await json(admin, 'GET', `/api/v2/legs/${created.body.legs[1].id}`)).body.leg);
  const tasksBefore = (await json(admin, 'GET', '/api/tasks')).body.tasks.length;
  assert.equal((await json(admin, 'POST', `/api/shipments/${id}/delay-impact/confirm`)).status, 200);
  const again = await json(admin, 'POST', `/api/shipments/${id}/delay-impact/confirm`);
  assert.equal(again.body.taskCreated, false, 'the same warning twice makes one task');
  assert.equal((await json(admin, 'GET', '/api/tasks')).body.tasks.length, tasksBefore + 1);
  assert.equal(JSON.stringify((await json(admin, 'GET', `/api/v2/legs/${created.body.legs[1].id}`)).body.leg), legsBefore, 'no leg was changed');
  assert.equal((await call(other, 'GET', `/api/shipments/${id}/delay-impact`)).status, 404);
  assert.equal((await call(other, 'POST', `/api/shipments/${id}/delay-impact/confirm`)).status, 404);
  // A one-leg load: answered, nothing late.
  const single = await json(admin, 'GET', `/api/shipments/${loadId}/delay-impact`);
  assert.equal(single.status, 200);
  assert.equal(single.body.multi, false);
});

/* ---------------- 3. customer message (RELAY): drafted, sent only after Send ---------------- */

test('customer message: RELAY drafts from the load\'s state; drafting sends nothing', async () => {
  const before = (await json(admin, 'GET', `/api/shipments/${loadId}/messages`)).body.messages?.length || 0;
  const draft = await json(admin, 'POST', `/api/shipments/${loadId}/messages/draft`, { recipient: 'customer', purpose: 'status_update' });
  assert.equal(draft.status, 200);
  assert.match(draft.body.draft.body, /is New/);
  assert.equal((await json(admin, 'GET', `/api/shipments/${loadId}/messages`)).body.messages?.length || 0, before, 'nothing was sent');
});

/* ---------------- VAULT page and AI activity log ---------------- */

test('the VAULT page lists the company\'s documents with their load; the AI activity log lists every call, per company', async () => {
  const docs = await json(admin, 'GET', '/api/documents');
  assert.equal(docs.status, 200);
  const mine = docs.body.documents.find((doc) => doc.id === docId);
  assert.equal(mine.shipmentId, loadId);
  assert.equal(mine.customer, 'Navoiy Textile');
  assert.equal(mine.extracted.confirmed.by, 'Alex Carter');
  assert.equal((await json(other, 'GET', '/api/documents')).body.documents.length, 0);

  const log = await json(admin, 'GET', '/api/ai/activity');
  assert.equal(log.status, 200);
  const vaultCalls = log.body.calls.filter((row) => row.agent === 'VAULT');
  assert.ok(vaultCalls.length >= 1);
  assert.equal(vaultCalls.at(-1).userName, 'Alex Carter');
  assert.equal(vaultCalls.at(-1).provider, 'google');
  assert.equal(vaultCalls.at(-1).inputTokens, 800);
  assert.ok(!JSON.stringify(log.body).includes('Navoiy Textile'), 'no document content in the log');
  assert.equal((await json(admin, 'GET', '/api/ai/activity?agent=FLOW')).body.calls.length, 0);
  assert.equal((await json(other, 'GET', '/api/ai/activity')).body.calls.length, 0);
  assert.equal((await call(operator, 'GET', '/api/ai/activity')).status === 200 || (await call(operator, 'GET', '/api/ai/activity')).status === 403, true);
});

/* ---------------- browser ---------------- */

test('browser: the three AI buttons in the load window, the side-by-side review, the VAULT page and the activity log', async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (_) {
    return;
  }
  fakeGemini();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => dialog.accept());
    const [name, ...value] = admin.split('=');
    await page.context().addCookies([{ name, value: value.join('='), url: base }]);
    await page.goto(`${base}/#/vault`);
    await page.locator('#vaultView table').waitFor();
    assert.ok(await page.locator('.side-nav [data-nav="vault"]').isVisible());
    await page.locator('#vaultView button', { hasText: 'Analyse document' }).first().click();
    await page.locator('#aiActionModal .review-row').first().waitFor();
    assert.ok(await page.locator('#aiActionModal iframe.doc-viewer').count() === 1, 'the PDF is shown next to the fields');
    assert.equal(await page.locator('#aiActionModal [data-field="truckPlate"]').evaluate((node) => node.classList.contains('level-bad')), true);
    assert.equal(await page.locator('#aiActionModal [data-field="grossWeight"]').evaluate((node) => node.classList.contains('level-warn')), true);
    await page.locator('#aiActionModal input[name="truckPlate"]').fill('01A123BC');
    await page.locator('#aiActionModal button', { hasText: 'Save' }).click();
    await page.waitForFunction(() => !document.getElementById('aiActionModal'));

    await page.evaluate((id) => openShipmentDetails(id), loadId);
    await page.locator('#aiActDelay').waitFor({ state: 'visible' });
    assert.ok(await page.locator('#aiActAnalyze').isVisible());
    assert.ok(await page.locator('#aiActMessage').isVisible());
    await page.locator('#aiActDelay').click();
    await page.locator('#aiActionModal .impact-table').waitFor();
    await page.locator('#aiActionModal .modal-close').click();
    await page.locator('#aiActMessage').click();
    await page.locator('#aiActionModal textarea[name="body"]').waitFor();
    assert.match(await page.locator('#aiActionModal textarea[name="body"]').inputValue(), /Navoiy|SHP-/);
    await page.locator('#aiActionModal .modal-close').click();

    await page.goto(`${base}/#/agents`);
    await page.locator('#agentsView .ai-log-table').waitFor();
    assert.ok(await page.locator('#agentsView .ai-log-table tbody tr').count() >= 1);
    assert.equal(await page.locator('#agentsView .agent-card').count(), 0, 'no more agent cards on this page');
    await page.goto(`${base}/#/settings`);
    await page.locator('#agentSettingsPanel details').waitFor();
    assert.ok((await page.locator('#agentSettingsPanel').textContent()).includes('SENTINEL'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
