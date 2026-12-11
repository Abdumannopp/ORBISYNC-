// Stage 2: three actions for people (Analyse document, Delay & risk, Prepare message) on top of the unchanged agents.
// Checks the promises: FLOW only drafts, VAULT changes nothing until a person saves, SENTINEL says "no data" without
// GPS, RELAY sends nothing without a person, the same source is read once, and consent, quota, plan, modules,
// permissions and company isolation still hold. No real AI or messaging provider is called.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-agent-actions-'));
process.env.NODE_ENV = 'development';
process.env.DATABASE_PATH = path.join(dir, 'a.db');
process.env.PORT = '0';
process.env.BCRYPT_COST = '10';
process.env.API_RATE_LIMIT_MAX = '5000';
process.env.WEIGHT_UNIT = 'kg';
process.env.CURRENCY = 'UZS';
process.env.MAX_RATE = '100000000';
process.env.GEMINI_API_KEY = 'AIzaAgentActionsTestKey0123456789abcdefg';
process.env.MESSAGING_PROVIDER = 'twilio';
process.env.TWILIO_ACCOUNT_SID = 'AC_TEST';
process.env.TWILIO_AUTH_TOKEN = 'secret-token';
process.env.TWILIO_SMS_FROM = '+15550001111';
process.env.TWILIO_WHATSAPP_FROM = '+15550002222';
delete process.env.GEMINI_MODEL;

const { app, initialize } = require('../server');
const database = require('../database');
const { runAsTenant } = require('../lib/tenant-context');
const aiGateway = require('../ai/gateway');
const messaging = require('../integrations/messaging');
const nexus = require('../agents/nexus');
const queue = require('../lib/job-queue');

let server;
let base;
let admin;
let operator;
let other;
let loadId;
let docId;
const sends = [];

const call = (cookie, method, url, body) => fetch(`${base}${url}`, {
  method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined
});
const json = async (cookie, method, url, body) => {
  const res = await call(cookie, method, url, body);
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
async function login(email, password) {
  const res = await call(null, 'POST', '/api/login', { email, password });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}
const pdf = (marker) => Buffer.concat([Buffer.from(`%PDF-1.4\n% ${marker}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`), Buffer.alloc(64, 1)]);
const upload = (cookie, shipment, bytes, { type = 'cmr', name = 'cmr.pdf' } = {}) => fetch(
  `${base}/api/shipments/${shipment}/documents?type=${type}&filename=${encodeURIComponent(name)}`,
  { method: 'POST', headers: { 'content-type': 'application/pdf', cookie }, body: bytes }
);
const settle = async () => { await queue.idle(); await nexus.idle(); };
const shipmentsCount = async (cookie = admin) => (await json(cookie, 'GET', '/api/shipments/search')).body.allCount;

const CMR = {
  consignor: 'Navoiy Textile', consignee: 'Almaty Trade', carrier: 'Silk Road Trucks', placeOfLoading: 'Tashkent', placeOfDelivery: 'Bishkek',
  date: '2030-05-10', truckPlate: '01A123BC', grossWeight: '18000', weightUnit: 'kg', packages: 33, goods: 'Cotton yarn', signedByConsignee: null, notes: null,
  fieldConfidence: { consignor: 0.97, placeOfLoading: 0.95, grossWeight: 0.62, truckPlate: 0.3 }
};
const ORDER = {
  customer: 'Bukhara Foods', customerPhone: null, reference: 'PO-9', origin: 'Bukhara', destination: 'Moscow', pickup: '2030-06-01', delivery: '2030-06-05',
  weight: '20', weightUnit: 't', equipment: 'Reefer', customerRate: null, customerRateCurrency: null, questions: ['Is it palletised?'], confidence: 0.8
};
// A fake Gemini: answers VAULT with the CMR and FLOW with the order (or what `override` says). Records every call.
function fakeGemini(override = null) {
  const calls = [];
  aiGateway.setTransport(async (url, init) => {
    const body = JSON.parse(init.body);
    const system = body.systemInstruction.parts[0].text;
    const agent = /You are VAULT/.test(system) ? 'VAULT' : 'FLOW';
    calls.push(agent);
    const reply = override ? override(agent) : (agent === 'VAULT' ? CMR : ORDER);
    if (reply && reply.status) return new Response('{}', { status: reply.status });
    return new Response(JSON.stringify({ modelVersion: 'gemini-2.5-flash-lite', candidates: [{ content: { parts: [{ text: typeof reply === 'string' ? reply : JSON.stringify(reply) }] } }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 60 } }), { status: 200 });
  });
  return calls;
}

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await login('admin@veyra.ai', 'admin123');
  operator = await login('demo@veyra.ai', 'demo123');
  const created = await call(admin, 'POST', '/api/platform/tenants', { companyName: 'Actions Other', adminName: 'Ao', adminEmail: 'ao@actions2.example', adminPassword: 'actions-other-pass-1', plan: 'growth' });
  assert.equal(created.status, 201);
  other = await login('ao@actions2.example', 'actions-other-pass-1');
  messaging.setTransport(async (url, init) => {
    sends.push(new URLSearchParams(init.body));
    return new Response(JSON.stringify({ sid: `SM${sends.length}` }), { status: 201, headers: { 'content-type': 'application/json' } });
  });
  // Documents are read only when a person asks, so the tests see exactly what each action does.
  assert.equal((await call(admin, 'PUT', '/api/settings/automations', { readDocuments: false })).status, 200);
  const load = await json(admin, 'POST', '/api/shipments', { customer: 'Navoiy Textile', customerPhone: '+998 90 111 22 33', origin: 'Tashkent', destination: 'Almaty', pickup: '2030-05-10', delivery: '2030-05-12', weight: 18000, equipment: 'Reefer' });
  assert.equal(load.status, 201);
  loadId = load.body.shipment.id;
  const res = await upload(admin, loadId, pdf('actions'));
  assert.equal(res.status, 201);
  docId = (await res.json()).document.id;
  await settle();
});

after(async () => {
  await settle();
  aiGateway.setTransport(null);
  messaging.setTransport(null);
  await new Promise((r) => server.close(r));
  await new Promise((r) => database.db.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- Analyse document: FLOW ---------------- */

test('FLOW only drafts: an order text becomes a draft for a NEW load; nothing is created; the same text is read once', async () => {
  const calls = fakeGemini();
  const loads = await shipmentsCount();
  const tasksBefore = (await json(admin, 'GET', '/api/analytics?days=1')).body.agents?.find((row) => row.agent === 'FLOW')?.calls || 0;
  const text = 'Hello, please send a reefer from Bukhara to Moscow, 20 t, pickup 1 June. PO-9.';
  const started = await json(admin, 'POST', '/api/ai/reviews', { kind: 'flow', text });
  assert.equal(started.status, 202);
  assert.equal(started.body.started, true);
  await settle();
  const review = (await json(admin, 'GET', `/api/ai/reviews/${started.body.review.id}`)).body.review;
  assert.equal(review.status, 'ready');
  assert.equal(review.kind, 'flow');
  assert.equal(review.result.draft.customer, 'Bukhara Foods');
  assert.equal(review.result.draft.weight, 20000);
  assert.equal(review.result.sourceText, text, 'the source is kept for the side-by-side view');
  assert.equal(await shipmentsCount(), loads, 'no load was created');
  assert.deepEqual(calls, ['FLOW']);
  const tasksAfter = (await json(admin, 'GET', '/api/analytics?days=1')).body.agents.find((row) => row.agent === 'FLOW').calls;
  assert.equal(tasksAfter, tasksBefore + 1, 'logged in agent_tasks like any agent call');

  // The same text again (a double click, a second tab): the same review, no new AI call.
  const again = await json(admin, 'POST', '/api/ai/reviews', { kind: 'flow', text });
  assert.equal(again.status, 200);
  assert.equal(again.body.started, false);
  assert.equal(again.body.review.id, review.id);
  await settle();
  assert.equal(calls.length, 1);
  // A FLOW review is never "confirmed" into the database: the draft goes to the New Shipment form.
  assert.equal((await json(admin, 'POST', `/api/ai/reviews/${review.id}/confirm`, { fields: {} })).status, 400);
  // Too long: refused before any job.
  assert.equal((await json(admin, 'POST', '/api/ai/reviews', { kind: 'flow', text: 'x'.repeat(4001) })).status, 413);
});

/* ---------------- Analyse document: VAULT ---------------- */

test('VAULT changes nothing by itself: the reading is a proposal; only Save writes, once; parallel clicks cost one call', async () => {
  const calls = fakeGemini();
  const before = (await json(admin, 'GET', `/api/shipments/${loadId}/documents`)).body.documents.find((doc) => doc.id === docId);
  const loadBefore = (await json(admin, 'GET', `/api/shipments/${loadId}`)).body;
  const [first, second] = await Promise.all([
    json(admin, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: loadId, documentId: docId }),
    json(admin, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: loadId, documentId: docId })
  ]);
  assert.equal(first.body.review.id, second.body.review.id, 'one review for one document');
  assert.equal([first.body.started, second.body.started].filter(Boolean).length, 1, 'one reading started');
  await settle();
  assert.deepEqual(calls, ['VAULT'], 'one AI call');
  const review = (await json(admin, 'GET', `/api/ai/reviews/${first.body.review.id}`)).body.review;
  assert.equal(review.status, 'ready');
  const row = (key) => review.result.rows.find((item) => item.key === key);
  assert.equal(row('consignor').level, 'ok');
  assert.equal(row('grossWeight').level, 'warn');
  assert.equal(row('truckPlate').level, 'bad');
  assert.equal(row('carrier').confidence, null, 'no certainty given: unknown');
  assert.equal(row('placeOfDelivery').check.status, 'mismatch', 'Bishkek is not the load\'s Almaty');
  const after = (await json(admin, 'GET', `/api/shipments/${loadId}/documents`)).body.documents.find((doc) => doc.id === docId);
  assert.deepEqual([after.extractionStatus, after.extracted], [before.extractionStatus, before.extracted], 'the document did not change');
  const loadAfter = (await json(admin, 'GET', `/api/shipments/${loadId}`)).body;
  assert.deepEqual([loadAfter.status, loadAfter.customerRate, loadAfter.destination], [loadBefore.status, loadBefore.customerRate, loadBefore.destination], 'the load did not change');

  // Save: wrong values are refused; then the checked values are written once, with who.
  const { fieldConfidence, ...checked } = CMR;
  const bad = await json(admin, 'POST', `/api/ai/reviews/${review.id}/confirm`, { fields: { ...checked, date: '2030-02-31' } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.fields, ['date']);
  const saved = await json(admin, 'POST', `/api/ai/reviews/${review.id}/confirm`, { fields: { ...checked, placeOfDelivery: 'Almaty', truckPlate: '01A123BC' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.comparison.mismatches, 0);
  const doc = (await json(admin, 'GET', `/api/shipments/${loadId}/documents`)).body.documents.find((item) => item.id === docId);
  assert.equal(doc.extracted.placeOfDelivery, 'Almaty');
  assert.equal(doc.extracted.confirmed.by, 'Alex Carter');
  assert.equal(doc.extracted.fieldConfidence, undefined);
  assert.equal((await json(admin, 'POST', `/api/ai/reviews/${review.id}/confirm`, { fields: checked })).status, 409, 'saved once');
  assert.equal((await json(admin, 'GET', '/api/audit')).body.entries.filter((entry) => entry.action === 'document.confirm').length, 1);
  // Asking again for the same file returns the saved review, no new call; "read again" is explicit.
  const reuse = await json(admin, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: loadId, documentId: docId });
  assert.equal(reuse.body.started, false);
  assert.equal(reuse.body.review.status, 'confirmed');
  await settle();
  assert.equal(calls.length, 1);
});

test('a wrong answer format, consent off, quota used up: clear errors, no load touched, the manual way stays open', async () => {
  // Answer in a wrong shape: the review fails, is not retried by the job queue, and nothing is filled in.
  const calls = fakeGemini(() => 'Sorry, I cannot read this.');
  const second = await upload(admin, loadId, pdf('format'), { name: 'cmr2.pdf' });
  const secondId = (await second.json()).document.id;
  const started = await json(admin, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: loadId, documentId: secondId });
  await settle();
  const failed = (await json(admin, 'GET', `/api/ai/reviews/${started.body.review.id}`)).body.review;
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /could not be read|fill the form by hand/i);
  assert.equal(calls.length, 1, 'not retried: every retry would be another paid call');
  const again = await json(admin, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: loadId, documentId: secondId });
  assert.equal(again.body.started, false, 'a failed reading is read again only on request');
  const forced = await json(admin, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: loadId, documentId: secondId, force: true });
  assert.equal(forced.body.started, true);
  await settle();
  // The file itself is always there to read by hand.
  assert.equal((await call(admin, 'GET', `/api/shipments/${loadId}/documents/${secondId}/file`)).status, 200);

  // Consent off: refused before anything is queued; no AI call.
  const noCall = fakeGemini();
  assert.equal((await call(admin, 'PUT', '/api/settings/ai-consent', { consent: false })).status, 200);
  const refused = await json(admin, 'POST', '/api/ai/reviews', { kind: 'flow', text: 'A new order text for consent.' });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'AI_CONSENT_REQUIRED');
  assert.match(refused.body.message, /by hand/);
  assert.equal((await call(admin, 'PUT', '/api/settings/ai-consent', { consent: true })).status, 200);
  // Company quota used up.
  const saved = process.env.AI_DAILY_LIMIT_PER_TENANT;
  process.env.AI_DAILY_LIMIT_PER_TENANT = '1';
  try {
    const limited = await json(admin, 'POST', '/api/ai/reviews', { kind: 'flow', text: 'A new order text for quota.' });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, 'AI_QUOTA_EXCEEDED');
  } finally {
    if (saved === undefined) delete process.env.AI_DAILY_LIMIT_PER_TENANT; else process.env.AI_DAILY_LIMIT_PER_TENANT = saved;
  }
  await settle();
  assert.equal(noCall.length, 0);
});

test('plan, module, permissions and company isolation still hold', async () => {
  fakeGemini();
  // A new company: the plan includes AI, but the "Document reading" module is off (stage 1).
  const load = await json(other, 'POST', '/api/shipments', { customer: 'Other Co', origin: 'A', destination: 'B', pickup: '2030-05-10', delivery: '2030-05-12', weight: 100, equipment: 'Reefer' });
  const otherDoc = (await (await upload(other, load.body.shipment.id, pdf('other'))).json()).document;
  const off = await json(other, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: load.body.shipment.id, documentId: otherDoc.id });
  assert.equal(off.status, 403);
  assert.equal(off.body.code, 'MODULE_DISABLED');
  // The other company cannot see or use this company's reviews or documents.
  const mine = (await json(admin, 'GET', '/api/ai/reviews')).body.reviews[0];
  assert.equal((await json(other, 'GET', `/api/ai/reviews/${mine.id}`)).status, 404);
  assert.equal((await json(other, 'POST', `/api/ai/reviews/${mine.id}/confirm`, { fields: {} })).status, 404);
  assert.equal((await json(other, 'POST', `/api/ai/reviews/${mine.id}/discard`)).status, 404);
  assert.equal((await json(other, 'POST', '/api/ai/reviews', { kind: 'vault', shipmentId: loadId, documentId: docId })).status, 403, 'their module is off');
  assert.equal((await json(other, 'GET', '/api/ai/reviews')).body.reviews.length, 0);
  // Bad requests and signed-out people.
  for (const body of [{}, { kind: 'trace' }, { kind: 'vault' }, { kind: 'flow' }, { kind: 'flow', inboxId: 'x' }]) {
    assert.equal((await call(admin, 'POST', '/api/ai/reviews', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(null, 'POST', '/api/ai/reviews', { kind: 'flow', text: 'x' })).status, 401);
});

/* ---------------- Delay & risk ---------------- */

test('Delay & risk: SENTINEL rules; without GPS it says "no data" and shows no position; a follow-up task is made once, on request', async () => {
  const late = await json(admin, 'POST', '/api/shipments', { customer: 'Late Co', origin: 'Tashkent', destination: 'Almaty', pickup: '2026-01-02', delivery: '2026-01-05', weight: 100, equipment: 'Reefer' });
  const id = late.body.shipment.id;
  const carrier = (await json(admin, 'POST', '/api/carriers', { name: 'Risk Trucks', mode: 'Truckload', phone: '+1 214 555 0177' })).body.carrier.id;
  assert.equal((await json(admin, 'PATCH', `/api/admin/shipments/${id}/status`, { status: 'Sourcing' })).status, 200);
  assert.equal((await json(admin, 'POST', `/api/admin/shipments/${id}/dispatch`, { carrierId: carrier, rate: 1000, driverName: 'Ali', driverPhone: '+998 90 000 00 01', truckPlate: '01B222CC' })).status, 200);
  const statusBefore = (await json(admin, 'GET', `/api/shipments/${id}`)).body.status;
  const risk = await json(admin, 'GET', `/api/shipments/${id}/risk`);
  assert.equal(risk.status, 200);
  assert.equal(risk.body.gps.status, 'no_data');
  assert.equal(risk.body.gps.lat, undefined, 'no position is invented');
  assert.equal(risk.body.route.status, 'no_data');
  assert.ok(risk.body.risks.some((item) => item.type === 'late_pickup' || item.type === 'late_delivery'));
  assert.equal((await json(admin, 'GET', `/api/shipments/${id}`)).body.status, statusBefore, 'nothing changed on the load');
  // A real GPS point (as the GPS integration stores it): shown with its age, never guessed.
  const gpsToken = (await json(admin, 'POST', '/api/integrations/gps/token')).body.token;
  assert.ok(gpsToken, 'GPS token');
  const posted = await fetch(`${base}/api/integrations/gps`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${gpsToken}` }, body: JSON.stringify({ positions: [{ truckPlate: '01B222CC', lat: 41.3, lng: 69.2, speed: 60, address: 'Chinaz' }] }) });
  assert.ok(posted.status < 300, `gps ${posted.status}`);
  const withGps = await json(admin, 'GET', `/api/shipments/${id}/risk`);
  assert.equal(withGps.body.gps.status, 'fresh');
  assert.equal(withGps.body.gps.lat, 41.3);
  assert.ok(withGps.body.gps.ageHours >= 0 && withGps.body.gps.ageHours < 1);
  // The follow-up task: on request only, once.
  const type = risk.body.risks[0].type;
  const tasksBefore = (await json(admin, 'GET', '/api/tasks')).body.tasks.length;
  assert.equal((await json(admin, 'POST', `/api/shipments/${id}/risk/task`, { type })).body.created, true);
  assert.equal((await json(admin, 'POST', `/api/shipments/${id}/risk/task`, { type })).body.created, false);
  assert.equal((await json(admin, 'GET', '/api/tasks')).body.tasks.length, tasksBefore + 1);
  assert.equal((await json(admin, 'POST', `/api/shipments/${id}/risk/task`, { type: 'not_a_risk' })).status, 409);
  assert.equal((await json(other, 'GET', `/api/shipments/${id}/risk`)).status, 404);
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'agents', 'trace.js')), 'no TRACE agent');
});

/* ---------------- Prepare message ---------------- */

test('Prepare message: RELAY drafts; nothing is sent until a person sends it', async () => {
  const sentBefore = sends.length;
  const history = async () => (await json(admin, 'GET', `/api/shipments/${loadId}/messages`)).body.messages?.length || 0;
  const before = await history();
  for (const [recipient, purpose] of [['customer', 'status_update'], ['customer', 'delivered'], ['carrier', 'booking_confirmation']]) {
    const draft = await json(admin, 'POST', `/api/shipments/${loadId}/messages/draft`, { recipient, purpose });
    assert.equal(draft.status, 200, `${recipient}/${purpose}`);
    assert.ok(draft.body.draft.body.length > 10);
  }
  assert.equal(sends.length, sentBefore, 'drafting sends nothing');
  assert.equal(await history(), before, 'nothing in the message history');
  // The send is a separate, explicit request (made by the window only after the person confirms the preview).
  assert.equal((await json(admin, 'POST', `/api/shipments/${loadId}/messages`, { recipient: 'customer', channel: 'whatsapp' })).status, 400, 'no text, no send');
  const sent = await json(admin, 'POST', `/api/shipments/${loadId}/messages`, { recipient: 'customer', channel: 'whatsapp', body: 'Your load is on its way.' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sends.length, sentBefore + 1);
});

/* ---------------- browser ---------------- */

// Browser checks need Playwright; without it they are reported as skipped, never as passed.
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { chromium = null; }

test('browser: the Actions bar, the side-by-side review, "GPS: no data", a message that waits for OK, and the #/agents hub', { skip: !chromium && 'Playwright is not installed', timeout: 120000 }, async () => {
  fakeGemini();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const [name, ...value] = admin.split('=');
    await page.context().addCookies([{ name, value: value.join('='), url: base }]);
    await page.goto(`${base}/#/shipments`);
    // Wait until the page has loaded the session (as a person would see the app signed in) before opening a load.
    await page.waitForFunction(() => typeof openShipmentDetails === 'function' && window.VeyraActions && document.body.classList.contains('signed-in'));
    await page.evaluate((id) => openShipmentDetails(id), loadId);
    await page.locator('#actRisk').waitFor({ state: 'visible' });
    assert.ok(await page.locator('#actAnalyse').isVisible());
    assert.ok(await page.locator('#actMessage').isVisible());

    await page.locator('#actRisk').click();
    await page.locator('#aiActionModal [data-gps="no_data"]').waitFor();
    assert.match(await page.locator('#aiActionModal [data-gps]').textContent(), /GPS: no data/);
    await page.locator('#aiActionModal .modal-close').click();

    // Analyse: the load has several papers; choose the one read before (cmr2.pdf failed, and shows "Read again").
    await page.locator('#actAnalyse').click();
    await page.locator('#aiActionModal .doc-choice button', { hasText: 'cmr2.pdf' }).click();
    await page.locator('#aiActionModal [data-state="error"]').waitFor();
    assert.ok(await page.locator('#aiActionModal button', { hasText: 'Read again' }).count() === 1, 'a failed reading offers "Read again"');
    await page.locator('#aiActionModal .modal-close').click();
    await page.locator('#actAnalyse').click();
    await page.locator('#aiActionModal .doc-choice button', { hasText: 'cmr.pdf' }).click();
    await page.locator('#aiActionModal .review-row').first().waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#aiActionModal .doc-viewer').count(), 1);
    assert.ok(await page.locator('#aiActionModal .review-sure', { hasText: 'unknown' }).count() >= 1, `"unknown" shown where no certainty was given: ${await page.locator('#aiActionModal').textContent()}`);
    await page.locator('#aiActionModal .modal-close').click();

    // Message: the preview asks for OK; cancelling sends nothing.
    const sentBefore = sends.length;
    await page.locator('#actMessage').click();
    await page.waitForFunction(() => document.querySelector('#aiActionModal textarea[name="body"]')?.value.length > 10);
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.locator('#aiActionModal button', { hasText: 'Send…' }).click();
    await page.waitForTimeout(300);
    assert.equal(sends.length, sentBefore, 'nothing was sent without OK');
    await page.locator('#aiActionModal .modal-close').click();

    await page.goto(`${base}/#/agents`);
    await page.locator('.action-hub').waitFor();
    assert.match(await page.locator('.action-hub').textContent(), /Three actions/);
    assert.ok(await page.locator('.agents-advanced').count() === 1, 'the agents stay, as the advanced view');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
