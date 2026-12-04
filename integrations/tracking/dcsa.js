// DCSA Track & Trace: the standard event model (not a vendor webhook). A DCSA-compliant carrier or platform POSTs its
// subscription callbacks: a JSON array of events (SHIPMENT, TRANSPORT, EQUIPMENT; IOT for reefer readings).
//
// Authentication (DCSA T&T 2.2 subscription callbacks): header "Notification-Signature: sha256=<hex>", the HMAC-SHA256
// of the raw request body with the subscription's shared secret. NOTE: this follows our reading of the DCSA T&T 2.2
// specification; the docs could not be fetched while this was written (see docs/INTEGRATIONS.md) — verify it with
// your DCSA publisher before enabling.
const crypto = require('node:crypto');
const { makeEvent, EventMappingError } = require('./events');

const id = 'dcsa';
const name = 'DCSA Track & Trace';
const envFlag = 'TRACKING_DCSA_ENABLED';

function hmacHex(secret, raw) {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

// secrets: [current, previous] (previous only during a rotation). Constant-time compare.
function verify({ rawBody, headers, secrets }) {
  const header = String(headers['notification-signature'] || '');
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return false;
  const given = Buffer.from(match[1].toLowerCase(), 'hex');
  return secrets.filter(Boolean).some((secret) => {
    const expected = Buffer.from(hmacHex(secret, rawBody), 'hex');
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  });
}

const place = (location) => {
  if (!location || typeof location !== 'object') return { location: null };
  const code = location.UNLocationCode || location.address?.UNLocationCode || null;
  const label = location.locationName || location.facilityCode || null;
  return {
    location: [label, code ? `(${code})` : null].filter(Boolean).join(' ') || code,
    latitude: location.latitude ?? null,
    longitude: location.longitude ?? null,
    code
  };
};

function referenceOf(event) {
  const refs = Array.isArray(event.documentReferences) ? event.documentReferences : [];
  const pick = (type) => refs.find((ref) => ref?.documentReferenceType === type)?.documentReferenceValue;
  return event.documentID || pick('TRD') || pick('BKG') || null;
}

function mapOne(event, { rawPayloadRef, receivedAt }) {
  if (!event || typeof event !== 'object') throw new EventMappingError('An event is not an object.');
  const call = event.transportCall || null;
  const where = place(event.eventLocation || call?.location);
  const codes = { SHIPMENT: event.shipmentEventTypeCode, TRANSPORT: event.transportEventTypeCode, EQUIPMENT: event.equipmentEventTypeCode, IOT: event.iotEventTypeCode };
  return makeEvent({
    provider: id,
    providerEventId: event.eventID,
    eventType: event.eventType,
    eventClassifierCode: event.eventClassifierCode,
    eventCode: codes[event.eventType] || null,
    eventTime: event.eventDateTime,
    receivedAt,
    location: where.location,
    latitude: where.latitude,
    longitude: where.longitude,
    transportCall: call ? {
      vesselName: call.vessel?.vesselName, vesselIMO: call.vessel?.vesselIMONumber,
      voyage: call.exportVoyageNumber || call.carrierVoyageNumber || call.carrierExportVoyageNumber,
      unLocationCode: call.UNLocationCode || where.code, facilityCode: call.facilityCode, modeOfTransport: call.modeOfTransport
    } : null,
    equipmentReference: event.equipmentReference,
    sourceReference: referenceOf(event),
    rawPayloadRef,
    emptyIndicatorCode: event.emptyIndicatorCode,
    // Reefer / IoT readings: only numbers that were sent; nothing is derived.
    reading: event.eventType === 'IOT' ? { temperatureC: event.temperature ?? event.measurements?.temperature, setpointC: event.setpointTemperature, humidity: event.humidity ?? event.measurements?.humidity } : null
  });
}

// body: the parsed JSON (an array of events, or { events: [...] }). Returns { events, errors }.
function parse(body, context) {
  const list = Array.isArray(body) ? body : (Array.isArray(body?.events) ? body.events : null);
  if (!list) throw new EventMappingError('A DCSA notification is a JSON array of events.');
  const events = [];
  const errors = [];
  list.slice(0, 500).forEach((item, index) => {
    try {
      events.push(mapOne(item, context));
    } catch (error) {
      errors.push(`event ${index + 1}: ${error.message}`);
    }
  });
  return { events, errors };
}

module.exports = { id, name, envFlag, verify, parse, signatureHeader: 'Notification-Signature', hmacHex };
