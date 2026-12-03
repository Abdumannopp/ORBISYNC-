// B/L reading with Mindee (an external OCR service), behind its own feature flag and its own company consent.
//
// Request: POST the file (multipart, field "document") to the Bill of Lading product with
//   "Authorization: Token <MINDEE_API_KEY>". The endpoint and the response fields below follow Mindee's Bill of Lading
//   v1 API as we know it; the docs could NOT be fetched while this was written (see docs/INTEGRATIONS.md). Check them
//   with one real document before switching VAULT_MINDEE_ENABLED on. MINDEE_BL_ENDPOINT can override the URL.
// Answer: document.inference.prediction.<field> = { value, confidence } (parties: { name, ... }).
// The file goes to Mindee only when the company's administrator agreed to external OCR (tenants.ocr_external_consent),
// which is separate from the Gemini consent.
const modeDetails = require('../../lib/mode-details');
const { BL_FIELDS, field } = require('./fields');

const id = 'mindee';
const name = 'Mindee';
const DEFAULT_ENDPOINT = 'https://api.mindee.net/v1/products/mindee/bill_of_lading/v1/predict';
const flagOn = () => ['1', 'true', 'yes', 'on'].includes(String(process.env.VAULT_MINDEE_ENABLED || '').trim().toLowerCase());
const available = () => flagOn() && Boolean(String(process.env.MINDEE_API_KEY || '').trim());

// The HTTP call, replaceable in tests (no test ever reaches Mindee).
let transport = async ({ url, apiKey, content, mime, filename }) => {
  const form = new FormData();
  form.append('document', new Blob([content], { type: mime || 'application/octet-stream' }), filename || 'document');
  const response = await fetch(url, { method: 'POST', headers: { Authorization: `Token ${apiKey}` }, body: form, signal: AbortSignal.timeout(45000) });
  const text = await response.text();
  if (!response.ok) throw Object.assign(new Error(`Mindee answered ${response.status}.`), { code: 'OCR_PROVIDER_FAILED' });
  try {
    return JSON.parse(text);
  } catch (_) {
    throw Object.assign(new Error('Mindee did not answer with JSON.'), { code: 'OCR_PROVIDER_FAILED' });
  }
};
const setTransport = (fn) => { transport = fn; };

const text = (value, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const isoDate = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);

async function extract(paper) {
  const answer = await transport({ url: process.env.MINDEE_BL_ENDPOINT || DEFAULT_ENDPOINT, apiKey: String(process.env.MINDEE_API_KEY || '').trim(), ...paper });
  const p = answer?.document?.inference?.prediction;
  if (!p || typeof p !== 'object') throw Object.assign(new Error('Mindee\'s answer has no prediction.'), { code: 'OCR_PROVIDER_FAILED' });
  const provenance = { provider: id, model: 'bill_of_lading/v1', source: 'ocr' };
  const pick = (node) => ({ value: node?.value ?? node?.name ?? null, confidence: node?.confidence });
  const unreadable = [];
  // Container numbers on the carrier items, checked like typed input (a wrong check digit is dropped and reported).
  const items = Array.isArray(p.carrier_items) ? p.carrier_items : [];
  const containers = [];
  let containerConfidence = null;
  for (const item of items.slice(0, 50)) {
    const raw = item?.container_number ?? item?.equipment_number;
    if (!raw) continue;
    try {
      containers.push(modeDetails.readContainerNo(String(raw)));
      containerConfidence = Math.min(containerConfidence ?? 1, Number(item.confidence ?? 0));
    } catch (_) {
      unreadable.push(`container ${text(String(raw), 20)}`);
    }
  }
  // The total weight only when EVERY item has a weight written in kg: a partial sum or another unit is left to a person.
  const kg = (item) => ['kg', 'kgs', 'kilogram', 'kilograms'].includes(String(item?.weight_unit || '').toLowerCase()) && Number(item?.gross_weight) > 0;
  const weightKg = items.length && items.every(kg) ? Math.round(items.reduce((sum, item) => sum + Number(item.gross_weight), 0) * 10) / 10 : null;
  const raw = {
    documentNumber: pick(p.bill_of_lading_number),
    shipper: pick(p.shipper),
    consignee: pick(p.consignee),
    carrier: pick(p.carrier),
    vessel: pick(p.vessel_name ?? p.vessel),
    voyage: pick(p.voyage_number ?? p.voyage),
    from: pick(p.port_of_loading),
    to: pick(p.port_of_discharge),
    date: { value: isoDate(p.date_of_issue?.value ?? p.departure_date?.value), confidence: p.date_of_issue?.confidence ?? p.departure_date?.confidence },
    containerNumbers: { value: [...new Set(containers)], confidence: containerConfidence },
    // Weight only in kg as written; another unit is left for a person (never converted on a guess).
    grossWeightKg: { value: weightKg, confidence: weightKg === null ? null : Math.min(...items.map((item) => Number(item.confidence ?? 0))) },
    pieces: { value: null, confidence: null },
    goods: { value: text(items.map((item) => item?.description).filter(Boolean).join('; '), 300), confidence: null }
  };
  const fields = {};
  for (const key of BL_FIELDS) {
    const value = typeof raw[key].value === 'string' ? text(raw[key].value) : raw[key].value;
    fields[key] = field(value, raw[key].confidence, provenance);
  }
  return { fields, unreadable };
}

module.exports = { id, name, consent: 'ocr', available, extract, setTransport, DEFAULT_ENDPOINT };
