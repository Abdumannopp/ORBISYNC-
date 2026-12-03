// B/L reading with Google Gemini, through VAULT (agents/vault.js extractTransport) and so through the AI gateway:
// the company's Gemini consent, quotas, the ledger and the answer checks all apply. No separate consent is needed here.
const vaultAgent = require('../../agents/vault');
const aiGateway = require('../../ai/gateway');
const { BL_FIELDS, field } = require('./fields');

const id = 'gemini';
const name = 'Google Gemini (VAULT)';

const available = () => aiGateway.isEnabled();

async function extract(paper, ctx) {
  const read = await vaultAgent.extractTransport(paper, 'bill_of_lading', ctx);
  const provenance = { provider: id, model: aiGateway.modelName(), source: 'ocr' };
  const confidence = read.fieldConfidence || {};
  const fields = {};
  for (const key of BL_FIELDS) {
    // VAULT reports grossWeight's confidence for the weight it converted to kg.
    const conf = key === 'grossWeightKg' ? confidence.grossWeight : confidence[key];
    fields[key] = field(read[key], conf, provenance);
  }
  return { fields, unreadable: read.unreadable || [] };
}

module.exports = { id, name, consent: 'ai', available, extract };
