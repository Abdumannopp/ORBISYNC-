// AI reviews (stage 2): "Analyse document" in the load window and on #/shipments.
//
// Two separate flows, never mixed:
//   kind 'vault' — a document already on a load (or on one of its legs) is read by VAULT and compared with that load
//                  or leg. The result is a PROPOSAL; the document's saved fields change only when a person confirms.
//   kind 'flow'  — an order text or email is read by FLOW into a DRAFT for a NEW load. Nothing is created: the person
//                  opens the New Shipment form with the draft and presses Create there (the normal route).
//
// Idempotency: one row per source (kind + source_key: the document's id, type and content hash, or the text's hash).
// Asking again for the same source returns the same review and starts no second AI call; a new reading of the same
// source needs an explicit "read again" (force). The reading runs as a durable job (lib/job-queue.js) whose
// idempotency key is the review and its attempt, so a double click or a retry of the request queues it once.
//
// Every AI call goes through the gateway (consent, company quota and the person's hourly quota, ledger, redaction,
// answer check) and is logged in agent_tasks like any other agent call. A failed reading is stored as failed and is NOT
// retried by the job queue (each retry would be another paid call); the person may read again.
const crypto = require('node:crypto');
const db = require('../database');
const jobQueue = require('./job-queue');
const flowAgent = require('../agents/flow');
const vaultAgent = require('../agents/vault');
const documentReview = require('./document-review');

const READABLE = ['cmr', 'pod', 'bill_of_lading', 'air_waybill', 'rail_waybill'];
const MAX_TEXT = flowAgent.MAX_INPUT_CHARS;
const sha = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

// The company's region settings for FLOW / VAULT (unit, currency, time zone), the same as the API uses.
let settingsFor = null;
function configure({ flowSettings }) {
  settingsFor = flowSettings;
}

const logger = (tenantId, shipmentId, actorId) => (task) => db.recordAgentTask(tenantId, { ...task, shipmentId, actorId })
  .catch((error) => console.error(JSON.stringify({ level: 'error', event: 'ai_audit_log_failed', tenantId, agent: task.agent, source: 'review', error: error.message })));

async function legFor(tenantId, shipmentId, document) {
  const mode = vaultAgent.TRANSPORT_DOC_MODES[document.type];
  const legs = (await db.getShipmentLegs(tenantId, shipmentId))?.legs || [];
  return legs.find((leg) => leg.id && leg.id === document.legId) || legs.find((leg) => leg.id && leg.mode === mode) || null;
}

// The job: read the source, store the proposal. Runs as the company (row level security applies).
async function run({ tenantId, reviewId, text: pastedText = null }) {
  const review = await db.getReview(tenantId, reviewId);
  if (!review || review.status !== 'queued') return; // already read, or discarded meanwhile
  if (!(await db.updateReview(tenantId, reviewId, { status: 'running' }, { from: ['queued'] }))) return;
  const userId = review.requestedBy || null;
  const settings = await settingsFor(tenantId);
  try {
    let result;
    if (review.kind === 'vault') {
      const shipmentId = Number(String(review.shipmentId).replace(/\D/g, ''));
      const [shipment, document, file] = await Promise.all([
        db.getShipment(tenantId, shipmentId), db.getDocument(tenantId, shipmentId, review.documentId), db.getDocumentFile(tenantId, shipmentId, review.documentId)
      ]);
      if (!shipment || !document || !file) throw Object.assign(new Error('The document or its load no longer exists.'), { code: 'NOT_FOUND' });
      const ctx = { log: logger(tenantId, shipmentId, userId), usage: { tenantId, ...(userId ? { userId } : {}) } };
      const paper = { content: file.content, mime: file.mime, filename: file.filename };
      const transport = Boolean(vaultAgent.TRANSPORT_DOC_MODES[document.type]);
      let fields;
      let comparison;
      if (transport) {
        fields = await vaultAgent.extractTransport(paper, document.type, ctx);
        const leg = await legFor(tenantId, shipmentId, document);
        comparison = leg ? vaultAgent.compareWithLeg(fields, leg, shipment) : { checks: [], mismatches: 0 };
      } else {
        fields = await vaultAgent.extractFields(paper, settings, ctx);
        comparison = vaultAgent.compareWithShipment(fields, shipment, { type: document.type });
      }
      result = { transport, documentType: document.type, fields, comparison, rows: documentReview.reviewRows(fields, comparison, { transport }), threshold: documentReview.THRESHOLD };
    } else {
      const source = review.inboxId ? await db.getInboxItem(tenantId, review.inboxId) : null;
      const text = review.inboxId ? (source ? `Subject: ${source.subject || ''}\n\n${source.body}` : null) : pastedText;
      if (!text) throw Object.assign(new Error('The order text is no longer available. Paste it again.'), { code: 'NOT_FOUND' });
      const ctx = { log: logger(tenantId, null, userId), usage: { tenantId, ...(userId ? { userId } : {}) } };
      const parsed = await flowAgent.parseOrder(text, settings, ctx);
      result = { ...parsed, sourceText: text };
    }
    await db.updateReview(tenantId, reviewId, { status: 'ready', result, error: null });
  } catch (error) {
    // Consent off, quota used up, the provider failed, an answer of the wrong shape: stored, not retried by the queue.
    await db.updateReview(tenantId, reviewId, { status: 'failed', error: error.message, result: { code: error.code || null } });
  }
}

// A pasted order text travels in the durable job's payload (not in the review row) until it is read; afterwards it is
// kept in the result as sourceText, for the side-by-side review.
jobQueue.register('ai.review', (payload) => run(payload));

/**
 * Starts (or returns) the review of one source.
 * source: { kind: 'vault', shipmentId, documentId } | { kind: 'flow', inboxId } | { kind: 'flow', text }
 * Returns { review, started } — started is false when an existing review was returned (no new AI call).
 */
async function request(tenantId, userId, source, { force = false } = {}) {
  let sourceKey;
  let row = {};
  let text = null;
  if (source.kind === 'vault') {
    const document = await db.getDocument(tenantId, source.shipmentId, source.documentId);
    if (!document) throw Object.assign(new Error('Document not found.'), { statusCode: 404 });
    if (!READABLE.includes(document.type)) throw Object.assign(new Error('Only CMR, proof of delivery, B/L, AWB and rail notes can be analysed.'), { statusCode: 400 });
    // One OCR provider per document: when B/Ls go to Mindee, a B/L is not also sent to Gemini (use POST /api/vault/parse-bl).
    if (document.type === 'bill_of_lading' && require('../integrations/ocr').chosenId() === 'mindee') {
      throw Object.assign(new Error('B/Ls are read by Mindee here: use "Read B/L".'), { statusCode: 409, code: 'OCR_PROVIDER_IS_MINDEE' });
    }
    const hash = await db.getDocumentHash(tenantId, source.documentId);
    sourceKey = `doc:${source.documentId}:${document.type}:${hash}`;
    row = { shipmentId: source.shipmentId, documentId: source.documentId };
  } else if (source.kind === 'flow' && source.inboxId) {
    const item = await db.getInboxItem(tenantId, source.inboxId);
    if (!item) throw Object.assign(new Error('Email not found.'), { statusCode: 404 });
    sourceKey = `inbox:${source.inboxId}:${sha(`${item.subject || ''}\u0000${item.body}`)}`;
    row = { inboxId: source.inboxId };
  } else if (source.kind === 'flow') {
    text = typeof source.text === 'string' ? source.text.trim() : '';
    if (!text) throw Object.assign(new Error('Paste the order text first.'), { statusCode: 400 });
    if (text.length > MAX_TEXT) throw Object.assign(new Error(`The text has ${text.length} characters; FLOW reads at most ${MAX_TEXT}. Fill the form by hand.`), { statusCode: 413, code: 'AI_INPUT_TOO_LONG' });
    sourceKey = `text:${sha(text)}`;
  } else {
    throw Object.assign(new Error('Unknown kind.'), { statusCode: 400 });
  }
  const { review, created } = await db.findOrCreateReview(tenantId, { kind: source.kind, sourceKey, requestedBy: userId, ...row });
  let start = created;
  if (!created && force && ['ready', 'failed', 'discarded'].includes(review.status)) {
    start = await db.updateReview(tenantId, review.id, { status: 'queued', result: null, error: null, requestedBy: userId }, { from: ['ready', 'failed', 'discarded'] });
  } else if (!created && review.status === 'failed' && !force) {
    start = false;
  }
  if (start) {
    const attempt = sha(`${review.id}:${Date.now()}:${Math.random()}`).slice(0, 12);
    await jobQueue.enqueue({ tenantId, kind: 'ai.review', lane: 'ai-review', payload: { tenantId, reviewId: review.id, ...(text ? { text } : {}) }, idempotencyKey: `review:${review.id}:${attempt}` });
  }
  return { review: await db.getReview(tenantId, review.id), started: start };
}

module.exports = { configure, request, run, READABLE };
