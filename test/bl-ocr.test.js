// Stage 3: B/L OCR through one provider interface (Gemini via VAULT, or Mindee). Synthetic answers only: neither
// Gemini nor Mindee is called. Covers: one provider per document (never both), consent (Mindee needs its own
// external-OCR consent, separate from Gemini's), confidence and provenance per field, needs_review below the
// threshold, the durable job, and that nothing is created or saved on a load.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-blocr-'));
Object.assign(process.env, {
  NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'o.db'), PORT: '0', BCRYPT_COST: '10', API_RATE_LIMIT_MAX: '5000', NEXUS_ENABLED: 'false',
  WEIGHT_UNIT: 'kg', GEMINI_API_KEY: 'AIza-test-gemini-key', DOCUMENT_STORAGE: 'database', MINDEE_API_KEY: 'mindee-test-key', VAULT_MINDEE_ENABLED: 'true'
});
delete process.env.GEMINI_MODEL;
delete process.env.VAULT_BL_OCR_PROVIDER;

const database = require('../database');
const queue = require('../lib/job-queue');
const aiGateway = require('../ai/gateway');
const mindee = require('../integrations/ocr/mindee');
const { runAsSystem } = require('../lib/tenant-context');
const { app, initialize } = require('../server');
const { db } = database;
const sql = { get: (text, params) => runAsSystem(() => database.sql.get(text, params)) };

let server; let base; let admin; let load; let blDoc; let cmrDoc;
const call = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', cookie: admin || '' }, body: body ? JSON.stringify(body) : undefined });
const json = async (...args) => { const res = await call(...args); return { status: res.status, body: await res.json() }; };
const pdf = (marker) => Buffer.concat([Buffer.from(`%PDF-1.4\n% ${marker}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`), Buffer.alloc(64, 1)]);
const upload = async (type, marker) => (await (await fetch(`${base}/api/shipments/${load.id}/documents?type=${type}&filename=${type}-${marker}.pdf`, { method: 'POST', headers: { 'content-type': 'application/pdf', cookie: admin }, body: pdf(marker) })).json()).document;

const calls = { gemini: 0, mindee: 0 };
const geminiAnswer = (reply) => aiGateway.setTransport(async () => {
  calls.gemini += 1;
  return new Response(JSON.stringify({ modelVersion: 'test/vision', candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 120 } }), { status: 200, headers: { 'content-type': 'application/json' } });
});
let mindeeReply = null;
mindee.setTransport(async ({ apiKey, url }) => {
  calls.mindee += 1;
  assert.equal(apiKey, 'mindee-test-key');
  assert.equal(url, mindee.DEFAULT_ENDPOINT);
  return mindeeReply;
});

const bl = {
  documentNumber: 'MSCUBL7788', shipper: 'Silk Road Foods', consignee: 'Hamburg Imports', carrier: 'MSC', vessel: 'MSC Aurora', voyage: 'AU123', flightNumber: null, trainNo: null,
  from: 'Poti, Georgia', to: 'Hamburg, Germany', date: '2026-12-08', containerNumbers: ['CSQU 305438-3'], wagonNumbers: [], pieces: 20, grossWeight: 18200, weightUnit: 'kg', goods: 'Dried fruit', notes: null
};
const sure = Object.fromEntries(['documentNumber', 'shipper', 'consignee', 'carrier', 'vessel', 'voyage', 'from', 'to', 'date', 'containerNumbers', 'pieces', 'grossWeight', 'goods'].map((key) => [key, 0.97]));

const counts = async () => ({
  loads: Number((await sql.get('SELECT COUNT(*) AS n FROM shipments')).n),
  legDetails: (await sql.get('SELECT details FROM shipment_legs WHERE id = ?', [load.legs[1].id])).details
});
const waitReview = async (id) => {
  await queue.idle();
  return (await json('GET', `/api/ai/reviews/${id}`)).body.review;
};

before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await call('POST', '/api/login', { email: 'admin@veyra.ai', password: 'admin123' });
  admin = res.headers.get('set-cookie').split(';')[0];
  assert.equal((await json('PUT', '/api/settings/ai-consent', { consent: true })).status, 200);
  const created = await json('POST', '/api/v2/shipments', {
    customer: 'Silk Road Foods', origin: 'Tashkent', destination: 'Hamburg', pickup: '2026-12-01', delivery: '2026-12-30', weight: 18000, equipment: 'Reefer',
    legs: [
      { mode: 'ROAD', origin: 'Tashkent', destination: 'Poti Port' },
      { mode: 'OCEAN', origin: 'Poti Port', destination: 'Hamburg Port', details: { vessel: 'MSC Aurora' } }
    ]
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  load = { id: created.body.shipment.id, legs: created.body.legs };
  blDoc = await upload('bill_of_lading', 'one');
  cmrDoc = await upload('cmr', 'cmr');
});
after(async () => {
  await queue.idle();
  aiGateway.setTransport(null);
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Gemini (the default): a B/L is read in the background into a review draft with confidence and provenance; nothing is created', async () => {
  const before = await counts();
  geminiAnswer({ ...bl, fieldConfidence: sure });
  const started = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: blDoc.id });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.provider, 'gemini');
  const review = await waitReview(started.body.review.id);
  assert.equal(review.kind, 'bl_ocr');
  assert.equal(review.status, 'ready', review.error);
  assert.equal(review.result.reviewStatus, 'ready');
  assert.deepEqual(review.result.fields.documentNumber, { value: 'MSCUBL7788', confidence: 0.97, provenance: { provider: 'gemini', model: aiGateway.modelName(), source: 'ocr' }, needsReview: false });
  assert.deepEqual(review.result.fields.containerNumbers.value, ['CSQU3054383']);
  assert.equal(review.result.fields.grossWeightKg.value, 18200);
  assert.deepEqual(review.result.legDraft, { billOfLading: 'MSCUBL7788', vessel: 'MSC Aurora', voyage: 'AU123', containerNo: 'CSQU3054383', portOfLoading: 'Poti, Georgia', portOfDischarge: 'Hamburg, Germany' });
  assert.deepEqual([calls.gemini, calls.mindee], [1, 0], 'one provider, one call');
  assert.deepEqual(await counts(), before, 'no load created, the leg is unchanged');
  assert.equal((await json('POST', `/api/ai/reviews/${review.id}/confirm`, { fields: {} })).status, 400, 'a B/L draft is not confirmed onto the load');
  // Asking again for the same document returns the same review: no second paid call.
  const again = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: blDoc.id });
  assert.deepEqual([again.status, again.body.started, again.body.review.id], [200, false, review.id]);
  await queue.idle();
  assert.equal(calls.gemini, 1);
});

test('low confidence: fields below the threshold, or with no confidence, are marked and the draft needs review', async () => {
  geminiAnswer({ ...bl, fieldConfidence: { ...sure, vessel: 0.41, containerNumbers: 0.6, goods: undefined } });
  const started = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: blDoc.id, force: true });
  assert.equal(started.status, 202);
  const review = await waitReview(started.body.review.id);
  assert.equal(review.result.reviewStatus, 'needs_review');
  assert.deepEqual(review.result.lowConfidence.sort(), ['containerNumbers', 'goods', 'vessel']);
  assert.deepEqual([review.result.fields.vessel.confidence, review.result.fields.vessel.needsReview], [0.41, true]);
  assert.equal(review.result.fields.documentNumber.needsReview, false);
  assert.equal(review.result.threshold, 0.85);
});

test('Mindee chosen with the external-OCR consent OFF: refused, and the file goes to no provider (not Gemini either)', async () => {
  process.env.VAULT_BL_OCR_PROVIDER = 'mindee';
  try {
    const before = { ...calls };
    const consent = await json('GET', '/api/settings/ocr-consent');
    assert.deepEqual([consent.body.consent, consent.body.provider, consent.body.external], [false, 'mindee', true]);
    const refused = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: blDoc.id });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'OCR_CONSENT_REQUIRED');
    // The Gemini consent is ON, but it does not cover Mindee; and the B/L is not sent to Gemini instead.
    const analyse = await json('POST', '/api/ai/reviews', { kind: 'vault', shipmentId: load.id, documentId: blDoc.id });
    assert.equal(analyse.status, 409, 'Analyse document does not send a B/L to Gemini while B/Ls go to Mindee');
    await queue.idle();
    assert.deepEqual(calls, before);
  } finally {
    delete process.env.VAULT_BL_OCR_PROVIDER;
  }
});

test('Mindee with consent ON: read once by Mindee only, mapped to the same fields with its own confidence', async () => {
  process.env.VAULT_BL_OCR_PROVIDER = 'mindee';
  try {
    assert.equal((await json('PUT', '/api/settings/ocr-consent', { consent: true })).body.consent, true);
    const before = { ...calls };
    mindeeReply = { document: { inference: { prediction: {
      bill_of_lading_number: { value: 'MSCUBL7788', confidence: 0.99 },
      shipper: { name: 'Silk Road Foods', confidence: 0.95 },
      consignee: { name: 'Hamburg Imports', confidence: 0.92 },
      carrier: { name: 'MSC', confidence: 0.9 },
      port_of_loading: { value: 'Poti', confidence: 0.88 },
      port_of_discharge: { value: 'Hamburg', confidence: 0.62 },
      date_of_issue: { value: '2026-12-08', confidence: 0.93 },
      carrier_items: [{ container_number: 'CSQU3054383', gross_weight: 18200, weight_unit: 'kg', description: 'Dried fruit', confidence: 0.9 }, { container_number: 'CSQU3054384', confidence: 0.9 }]
    } } } };
    const started = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: blDoc.id });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(started.body.provider, 'mindee');
    const review = await waitReview(started.body.review.id);
    assert.equal(review.status, 'ready', review.error);
    assert.deepEqual([calls.mindee - before.mindee, calls.gemini - before.gemini], [1, 0], 'never sent to both');
    const { fields } = review.result;
    assert.equal(fields.documentNumber.provenance.provider, 'mindee');
    assert.deepEqual(fields.containerNumbers.value, ['CSQU3054383'], 'a container failing its check digit is dropped');
    assert.deepEqual(review.result.unreadable, ['container CSQU3054384']);
    assert.equal(fields.grossWeightKg.value, null, 'the weight of an item without a unit is not guessed');
    assert.deepEqual([fields.to.value, fields.to.needsReview], ['Hamburg', true]);
    assert.equal(review.result.reviewStatus, 'needs_review');
  } finally {
    delete process.env.VAULT_BL_OCR_PROVIDER;
  }
});

test('Mindee chosen but switched off: refused, with no silent fallback to Gemini; other documents are refused', async () => {
  process.env.VAULT_BL_OCR_PROVIDER = 'mindee';
  process.env.VAULT_MINDEE_ENABLED = 'false';
  try {
    const before = { ...calls };
    const off = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: blDoc.id, force: true });
    assert.deepEqual([off.status, off.body.code], [503, 'OCR_OFF']);
    await queue.idle();
    assert.deepEqual(calls, before);
  } finally {
    delete process.env.VAULT_BL_OCR_PROVIDER;
    process.env.VAULT_MINDEE_ENABLED = 'true';
  }
  const notBl = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: cmrDoc.id });
  assert.deepEqual([notBl.status, notBl.body.code], [400, 'NOT_A_BL']);
  assert.equal((await json('POST', '/api/vault/parse-bl', { shipmentId: load.id })).status, 400);
});

test('consent withdrawn after the request: the job checks again and sends nothing', async () => {
  process.env.VAULT_BL_OCR_PROVIDER = 'mindee';
  try {
    const second = await upload('bill_of_lading', 'two');
    const before = { ...calls };
    // Hold the queue so the consent can change between the request and the job.
    const original = queue.settings.concurrency;
    queue.settings.concurrency = 0;
    let started;
    try {
      started = await json('POST', '/api/vault/parse-bl', { shipmentId: load.id, documentId: second.id });
      assert.equal(started.status, 202);
      assert.equal((await json('PUT', '/api/settings/ocr-consent', { consent: false })).body.consent, false);
    } finally {
      queue.settings.concurrency = original;
    }
    const review = await waitReview(started.body.review.id);
    assert.equal(review.status, 'failed');
    assert.match(review.error, /agree to external OCR/);
    assert.deepEqual(calls, before);
  } finally {
    delete process.env.VAULT_BL_OCR_PROVIDER;
  }
});
