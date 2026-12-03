// "Read B/L" (stage 3): POST /api/vault/parse-bl. A bill of lading already on a load is read by ONE OCR provider
// (integrations/ocr: Gemini through VAULT, or Mindee) as a durable background job.
//
// - The result is an ai_reviews row (kind 'bl_ocr'): every field with its confidence and provenance, a review state
//   ('needs_review' when any field is below the confidence threshold) and a leg-details DRAFT. Nothing is saved to a
//   load or leg and no load is ever created: a person copies what they checked.
// - One reading per document content and provider (source key): asking again returns the same review, so a double
//   click does not pay twice. { force } reads again.
// - Consent: Gemini needs the company's AI consent (checked by the AI gateway); Mindee needs the company's separate
//   consent to external OCR, checked when asked AND again when the job runs (it may have been withdrawn meanwhile).
// - A failed reading is stored as failed and not retried by the queue (each retry would be another paid call).
const crypto = require('node:crypto');
const db = require('../database');
const jobQueue = require('./job-queue');
const ocr = require('../integrations/ocr');
const { summarize, legDraft } = require('../integrations/ocr/fields');

const KIND = 'bl_ocr';
const err = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

const logger = (tenantId, shipmentId, actorId) => (task) => db.recordAgentTask(tenantId, { ...task, shipmentId, actorId })
  .catch((error) => console.error(JSON.stringify({ level: 'error', event: 'ai_audit_log_failed', tenantId, agent: task.agent, source: 'bl_ocr', error: error.message })));

async function consentProblem(tenantId, provider) {
  if (provider.consent === 'ocr' && !(await db.getOcrConsent(tenantId)).consent) {
    return err(403, 'OCR_CONSENT_REQUIRED', `${provider.name} is an external OCR service: an administrator must agree to external OCR first (Team & settings). This is separate from the Gemini consent.`);
  }
  return null;
}

async function run({ tenantId, reviewId }) {
  const review = await db.getReview(tenantId, reviewId);
  if (!review || review.status !== 'queued') return;
  if (!(await db.updateReview(tenantId, reviewId, { status: 'running' }, { from: ['queued'] }))) return;
  const userId = review.requestedBy || null;
  const providerId = String(review.sourceKey || '').split(':').pop();
  try {
    const provider = ocr.PROVIDERS[providerId];
    if (!provider || !provider.available()) throw err(503, 'OCR_OFF', 'The chosen OCR provider is not switched on any more.');
    const problem = await consentProblem(tenantId, provider);
    if (problem) throw problem;
    const shipmentId = Number(String(review.shipmentId).replace(/\D/g, ''));
    const [document, file] = await Promise.all([db.getDocument(tenantId, shipmentId, review.documentId), db.getDocumentFile(tenantId, shipmentId, review.documentId)]);
    if (!document || !file) throw err(404, 'NOT_FOUND', 'The document or its load no longer exists.');
    const ctx = { log: logger(tenantId, shipmentId, userId), usage: { tenantId, ...(userId ? { userId } : {}) } };
    const read = await provider.extract({ content: file.content, mime: file.mime, filename: file.filename }, ctx);
    const state = summarize(read.fields);
    await db.updateReview(tenantId, reviewId, {
      status: 'ready',
      error: null,
      result: { provider: provider.id, documentType: 'bill_of_lading', reviewStatus: state.status, lowConfidence: state.lowConfidence, threshold: state.threshold,
        fields: read.fields, unreadable: read.unreadable, legDraft: legDraft(read.fields), createsNothing: true }
    });
  } catch (error) {
    await db.updateReview(tenantId, reviewId, { status: 'failed', error: error.message, result: { code: error.code || null, provider: providerId } });
  }
}

jobQueue.register('vault.parse_bl', (payload) => run(payload));

// Starts (or returns) the B/L reading of one document. Returns { review, started, provider }.
async function request(tenantId, userId, { shipmentId, documentId }, { force = false } = {}) {
  const { provider, problem } = ocr.choose();
  if (!provider) throw err(503, 'OCR_OFF', `${problem} You can still fill the B/L details by hand.`);
  const consent = await consentProblem(tenantId, provider);
  if (consent) throw consent;
  const document = await db.getDocument(tenantId, shipmentId, documentId);
  if (!document) throw err(404, 'NOT_FOUND', 'Document not found.');
  if (document.type !== 'bill_of_lading') throw err(400, 'NOT_A_BL', 'Only a document saved as a bill of lading can be read here.');
  const hash = await db.getDocumentHash(tenantId, documentId);
  const sourceKey = `bl:${documentId}:${hash}:${provider.id}`;
  const { review, created } = await db.findOrCreateReview(tenantId, { kind: KIND, sourceKey, requestedBy: userId, shipmentId, documentId });
  let start = created;
  if (!created && force && ['ready', 'failed', 'discarded'].includes(review.status)) {
    start = await db.updateReview(tenantId, review.id, { status: 'queued', result: null, error: null, requestedBy: userId }, { from: ['ready', 'failed', 'discarded'] });
  }
  if (start) {
    const attempt = crypto.randomBytes(6).toString('hex');
    await jobQueue.enqueue({ tenantId, kind: 'vault.parse_bl', lane: 'ai-review', payload: { tenantId, reviewId: review.id }, idempotencyKey: `bl:${review.id}:${attempt}`, maxAttempts: 1 });
  }
  return { review: await db.getReview(tenantId, review.id), started: Boolean(start), provider: provider.id };
}

module.exports = { request, run, KIND };
