// B/L OCR providers (stage 3). One interface:
//   id, name
//   consent     'ai'  → the company's Gemini consent (checked by the AI gateway)
//               'ocr' → the company's separate consent to external OCR (tenants.ocr_external_consent)
//   available() → configured and switched on on this server
//   extract(paper, ctx) → { fields: { key: { value, confidence, provenance, needsReview } }, unreadable: [] }
//
// Exactly ONE provider reads a document: VAULT_BL_OCR_PROVIDER chooses it ('gemini' by default, or 'mindee'). A
// document is never sent to both, and when the chosen provider is not available there is no silent fallback to the
// other one (the company agreed to a specific provider): the request is refused with a clear message.
const gemini = require('./gemini');
const mindee = require('./mindee');

const PROVIDERS = { gemini, mindee };

function chosenId() {
  const value = String(process.env.VAULT_BL_OCR_PROVIDER || 'gemini').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDERS, value) ? value : null;
}

// { provider, problem }: provider is null with a problem when nothing can read B/Ls now.
function choose() {
  const id = chosenId();
  if (!id) return { provider: null, problem: `VAULT_BL_OCR_PROVIDER must be "gemini" or "mindee".` };
  const provider = PROVIDERS[id];
  if (!provider.available()) {
    return { provider: null, problem: id === 'mindee' ? 'Mindee is chosen but not switched on (VAULT_MINDEE_ENABLED and MINDEE_API_KEY).' : 'AI is not configured.' };
  }
  return { provider, problem: null };
}

module.exports = { PROVIDERS, choose, chosenId };
