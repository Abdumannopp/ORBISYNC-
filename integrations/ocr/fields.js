// The B/L fields every OCR provider is mapped into (stage 3). Each field is { value, confidence, provenance }:
//   value       the value as read (checked by the same rules as typed input), or null
//   confidence  0..1 as the provider reported it, or null when the provider gave none
//   provenance  { provider, model, source: 'ocr' } — who read it
// A field whose confidence is below THRESHOLD (or unknown while it has a value) is marked needsReview. Nothing here is
// ever saved to a load: the result is a review draft a person checks.
const THRESHOLD = Number(process.env.VAULT_OCR_CONFIDENCE_THRESHOLD) > 0 && Number(process.env.VAULT_OCR_CONFIDENCE_THRESHOLD) <= 1
  ? Number(process.env.VAULT_OCR_CONFIDENCE_THRESHOLD) : 0.85;

const BL_FIELDS = ['documentNumber', 'shipper', 'consignee', 'carrier', 'vessel', 'voyage', 'from', 'to', 'date', 'containerNumbers', 'grossWeightKg', 'pieces', 'goods'];

const empty = (value) => value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length);

function field(value, confidence, provenance) {
  const number = typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? Math.round(confidence * 100) / 100 : null;
  const hasValue = !empty(value);
  return {
    value: hasValue ? value : null,
    confidence: hasValue ? number : null,
    provenance,
    needsReview: hasValue && (number === null || number < THRESHOLD)
  };
}

// fields: { key: { value, confidence, provenance, needsReview } } → the whole result's review state.
function summarize(fields) {
  const low = Object.entries(fields).filter(([, item]) => item.needsReview).map(([key]) => key);
  const read = Object.values(fields).filter((item) => item.value !== null).length;
  return { status: low.length || !read ? 'needs_review' : 'ready', lowConfidence: low, fieldsRead: read, threshold: THRESHOLD };
}

// The leg details a person may copy into an OCEAN leg after checking (a draft: never applied automatically).
function legDraft(fields) {
  const v = (key) => fields[key]?.value ?? null;
  return {
    billOfLading: v('documentNumber'), vessel: v('vessel'), voyage: v('voyage'),
    containerNo: Array.isArray(v('containerNumbers')) ? v('containerNumbers')[0] || null : null,
    portOfLoading: v('from'), portOfDischarge: v('to')
  };
}

module.exports = { THRESHOLD, BL_FIELDS, field, summarize, legDraft };
