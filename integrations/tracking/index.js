// Tracking provider adapters (stage 3). Every adapter has the same interface:
//   id, name           'dcsa' | 'terminal49' | 'shipsgo'
//   envFlag            the server feature flag that switches it on (each provider on its own)
//   verify({ rawBody, headers, secrets })  → true when the request is signed by the provider with one of the
//                      company's secrets (current, and the previous one during a rotation); constant-time compare
//   parse(body, { rawPayloadRef, receivedAt }) → { events: [canonical event], errors: [text] }
//   signatureHeader    the header the provider signs with (null when the provider does not sign)
//
// One provider failing or switched off never affects another, nor manual tracking: each has its own flag, its own
// company connection and its own jobs.
const dcsa = require('./dcsa');
const terminal49 = require('./terminal49');
const shipsgo = require('./shipsgo');

const ADAPTERS = { dcsa, terminal49, shipsgo };
const IDS = Object.keys(ADAPTERS);

const flagOn = (adapter) => ['1', 'true', 'yes', 'on'].includes(String(process.env[adapter.envFlag] || '').trim().toLowerCase());
const get = (id) => (Object.prototype.hasOwnProperty.call(ADAPTERS, id) ? ADAPTERS[id] : null);
const enabled = (id) => Boolean(get(id) && flagOn(get(id)));

module.exports = { ADAPTERS, IDS, get, enabled };
