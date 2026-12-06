// ShipsGo container tracking, mapped to the canonical (DCSA-shaped) event.
//
// Authentication: ShipsGo's webhook signing could NOT be confirmed from its docs while this was written (the docs
// host was unreachable; see docs/INTEGRATIONS.md). So no signature is assumed: a ShipsGo webhook is accepted only
// with the company's high-entropy webhook key (the URL ORBISYNC shows, "?key=..."), which also identifies the company.
// If ShipsGo signs its webhooks, add the check here before relying on it in production.
//
// Payload: the shape below is ASSUMED from ShipsGo's container-tracking API (a container with its movements) and
// must be checked with one real webhook before the feature flag is switched on:
//   { containerNumber, blReferenceNo, movements: [{ id?, event, eventDate, location, locode, vessel, voyage, actual }] }
const crypto = require('node:crypto');
const { makeEvent, EventMappingError } = require('./events');

const id = 'shipsgo';
const name = 'ShipsGo';
const envFlag = 'TRACKING_SHIPSGO_ENABLED';

// No signature to check (see above): the webhook key, checked before this, is the authentication.
const verify = () => true;

const EVENTS = {
  'GATE IN': ['EQUIPMENT', 'GTIN'],
  'LOADED': ['EQUIPMENT', 'LOAD'],
  'DEPARTURE': ['TRANSPORT', 'DEPA'],
  'ARRIVAL': ['TRANSPORT', 'ARRI'],
  'DISCHARGED': ['EQUIPMENT', 'DISC'],
  'GATE OUT': ['EQUIPMENT', 'GTOT']
};

function parse(body, { rawPayloadRef, receivedAt }) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.movements)) throw new EventMappingError('A ShipsGo notification needs a movements list.');
  const events = [];
  const errors = [];
  for (const [index, move] of body.movements.slice(0, 200).entries()) {
    const mapped = EVENTS[String(move?.event || '').trim().toUpperCase()];
    if (!mapped) {
      errors.push(`movement ${index + 1}: event "${String(move?.event).slice(0, 40)}" is not mapped`);
      continue;
    }
    // Without an id from ShipsGo, the movement itself (container, event, time, place) is its id: the same movement
    // sent again is the same event.
    const fallbackId = crypto.createHash('sha256').update([body.containerNumber, move.event, move.eventDate, move.locode || move.location].join('|')).digest('hex').slice(0, 32);
    try {
      events.push(makeEvent({
        provider: id,
        providerEventId: move.id ? String(move.id) : fallbackId,
        eventType: mapped[0], eventCode: mapped[1], eventClassifierCode: move.actual === false ? 'EST' : 'ACT',
        eventTime: move.eventDate,
        receivedAt,
        location: [move.location, move.locode ? `(${move.locode})` : null].filter(Boolean).join(' ') || null,
        transportCall: { vesselName: move.vessel, voyage: move.voyage, unLocationCode: move.locode, modeOfTransport: 'VESSEL' },
        equipmentReference: body.containerNumber,
        sourceReference: body.blReferenceNo || body.bookingNumber || null,
        rawPayloadRef
      }));
    } catch (error) {
      errors.push(`movement ${index + 1}: ${error.message}`);
    }
  }
  return { events, errors };
}

module.exports = { id, name, envFlag, verify, parse, signatureHeader: null };
